// AGE-6621 (duet #297): what the texting launch rests on, end to end. Texts arrive at the real webhook route, wait in a
// queue, and are answered by the real engine and consumer through a recording relay on a fixed clock: nothing is sent.
// The pieces have their own tests (engine, consumer, contacts, outbound, bluebubbles, twilio); this file checks they
// hold together: one confirmed STOP and then silence on every path that can text, FORGET ME leaving nothing that names
// the person, one shared cold-text cap, the per-person cap, the language following the person, and webhooks that cannot
// be forged or replayed. Numbers are the fictional 555 series.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, fakeBucket, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: worker} = await import('../server/index.ts');
const {consumeAdvisor, consumeAdvisorDeadLetters, notifyAdmin, releaseHeld, ADVISOR_QUEUE_NAME, ADVISOR_DLQ_NAME} = await import('../server/advisor/consumer.ts');
const {runTurn} = await import('../server/advisor/engine.ts');
const {checkOutbound, coldKey} = await import('../server/advisor/outbound-guard.ts');
const {deriveKeys, phoneHash} = await import('../server/advisor/contacts.ts');
const {storeInbound} = await import('../server/advisor/inbound.ts');
const {t} = await import('../server/advisor/strings.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const KEY = Buffer.alloc(32, 7).toString('base64'), TOKEN = 'tok_' + 'a'.repeat(40);
const T0 = Date.parse('2026-10-05T17:00:00Z'), MINUTE = 60000, DAY = 86400000;
const PHONE = '+15555550101';
const iso = ms => new Date(ms).toISOString();
const text = read('./fixtures/advisor/bluebubbles/text.json');
const quiet = async fn => { const saved = {log: console.log, warn: console.warn, error: console.error}; console.log = console.warn = console.error = () => {}; try { return await fn(); } finally { Object.assign(console, saved); } };
const ASSETS = {fetch: async () => new Response('', {status: 299})};

/** One phone, one Worker: say() posts the relay's webhook and drains the queue; it returns the texts sent back. */
function line(vars = {}) {
  const {sql, db} = advisorDatabase(), sent = [], pending = [], bucket = fakeBucket();
  let guid = 0, now = T0;
  const channel = {name: 'bluebubbles', async send(m) { sent.push(m.text); return {providerId: `out-${sent.length}`, status: 'sent'}; }};
  const env = {ASSETS, TEXT_ADVISOR_ENABLED: 'true', DB: db, ADVISOR_PHONE_KEY: KEY, ADVISOR_WEBHOOK_TOKEN: TOKEN, ADVISOR_NUMBER: '+15555550100',
    ADVISOR_MEDIA: bucket, ADVISOR_QUEUE: {async send(body) { pending.push(body.message_id); }}, ...vars};
  const deps = {channelFor: () => channel, sleep: async () => {}, now: () => now, handler: runTurn};
  const webhook = (body, id = `GUID-${++guid}`) => { const w = structuredClone(text); w.data.text = body; w.data.guid = id; return w; };
  const post = (payload, token = TOKEN) => quiet(() => worker.fetch(new Request(`https://skippercast.com/api/advisor/inbound/bluebubbles/${token}`,
    {method: 'POST', headers: {'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.9'}, body: JSON.stringify(payload)}), env));
  const deliver = (id, over = {}) => quiet(() => consumeAdvisor({queue: ADVISOR_QUEUE_NAME, messages: [{id, body: {message_id: id}, attempts: 1, ack() {}, retry() {}}], ackAll() {}, retryAll() {}}, env, {...deps, ...over}));
  /** The webhook stamps rows with the real clock; move them onto the test's clock before the turn runs. */
  const stamp = id => sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(now), id);
  const say = async (body, over) => {
    const from = sent.length;
    now += MINUTE;
    assert.equal((await post(webhook(body))).status, 200);
    while (pending.length) { const id = pending.shift(); stamp(id); await deliver(id, over); }
    return sent.slice(from);
  };
  const contact = () => sql.prepare('SELECT * FROM advisor_contacts WHERE phone_enc IS NOT NULL').get();
  return {sql, db, env, deps, sent, pending, bucket, channel, webhook, post, deliver, say, contact, clock: () => now, wait: ms => { now += ms; }};
}

const STOP_WORDS = ['STOP', 'stopall', 'Unsubscribe', 'CANCEL', 'end', 'quit', 'ALTO', 'parar'];

dbTest('every opt-out word sends one confirmation from the catalogue, in the language of the word, and then silence until START', async () => {
  for (const word of STOP_WORDS) {
    const l = line(), language = ['ALTO', 'parar'].includes(word) ? 'es' : 'en';
    await l.say('HELP');
    assert.deepEqual(await l.say(word), [t(language, 'stop_done')], word);
    assert.equal(l.contact().status, 'stopped', word);
    for (const later of [word, 'HELP', 'AYUDA', 'what is biting?']) assert.deepEqual(await l.say(later), [], `${later} after ${word}`);
    assert.deepEqual(await l.say('START'), [t('en', 'welcome')], `START after ${word}`);
    assert.equal(l.contact().status, 'active');
  }
});

dbTest('HELP and AYUDA send the catalogue text, after the welcome only on a first contact', async () => {
  for (const [word, language] of [['HELP', 'en'], ['ayuda', 'es']]) {
    const l = line(), first = await l.say(word);
    assert.equal(first[0], t(language, 'welcome'), word);
    assert.equal(first.at(-1), t(language, 'help'), word);
    assert.deepEqual(await l.say(word), [t(language, 'help')], `${word} again`);
  }
});

dbTest('a stopped person gets nothing from any path that can text them, scheduled or not', async () => {
  const l = line();
  await l.say('HELP');
  await l.say('STOP');
  const id = l.contact().id, hash = l.contact().phone_hash, before = l.sent.length;
  // A reply held while the relay was down, and the cron tick that would release it.
  l.sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,created_at) VALUES('held1',?,'out','imessage','Held reply','held',?)").run(id, iso(l.clock()));
  const released = await quiet(() => releaseHeld(l.env, l.deps, l.clock() + MINUTE));
  assert.deepEqual([released.released, released.failed], [0, 1]);
  assert.equal(l.sql.prepare("SELECT status FROM advisor_messages WHERE id='held1'").get().status, 'failed', 'not left to go out after START');
  // A failed turn's apology.
  l.sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,created_at) VALUES('dead1',?,'in','imessage','x','processing',?)").run(id, iso(l.clock()));
  const dead = await quiet(() => consumeAdvisorDeadLetters({queue: ADVISOR_DLQ_NAME, messages: [{id: 'd', body: {message_id: 'dead1'}, attempts: 4, ack() {}, retry() {}}], ackAll() {}, retryAll() {}}, l.env, l.deps));
  assert.deepEqual([dead.failed, dead.apologies], [1, 0]);
  // The owner's review notice, when the stopped person is the owner's own test contact.
  l.sql.prepare("UPDATE advisor_contacts SET role='admin-test' WHERE id=?").run(id);
  assert.equal(await quiet(() => notifyAdmin({...l.env, ADVISOR_ADMIN_CONTACT_ID: id}, {id: 'a'.repeat(32), kind: 'skipper', reason: 'new_skipper'}, l.deps)), false);
  // Every text we start: a web link code, a crew invitation, an admin invite.
  for (const kind of ['link_code', 'crew_invite', 'admin_invite'])
    assert.deepEqual(await checkOutbound(l.db, {globalDailyCold: 50}, {kind, recipientHash: hash, origin: 'someone', now: l.clock()}), {ok: false, reason: 'stopped'}, kind);
  assert.equal(l.sent.length, before, 'nothing went out');
});

/** Every row of every table as text, except the tables named: a trace of the person anywhere is found. */
function traces(sql, needles) {
  const found = [];
  for (const {name} of sql.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all())
    for (const row of sql.prepare(`SELECT * FROM "${name}"`).all()) for (const needle of needles) if (JSON.stringify(row).includes(needle)) found.push(name);
  return [...new Set(found)].sort();
}

dbTest('FORGET ME then DELETE: one confirmation, and no table or stored object names the person any more', async () => {
  const l = line();
  await l.say('HELP');
  const {id, phone_hash, phone_enc} = l.contact(), at = iso(l.clock());
  l.sql.prepare("INSERT INTO advisor_media(id,contact_id,message_id,provider_ref,kind,mime,bytes,r2_key,sha256,publish_state,created_at) SELECT 'media1',?,id,'ref','image','image/jpeg',1,?,'x','private',? FROM advisor_messages LIMIT 1").run(id, `advisor/media/${id}/media1.jpg`, at);
  l.sql.prepare("INSERT INTO advisor_reviews(id,kind,ref_id,reason,status,opened_at) VALUES('review1','media','media1','new','open',?)").run(at);
  for (const key of [`advisor.flow.${id}`, `advisor.link.${id}`, `advisor.share.${id}`, `advisor.crewinvite.${id}`, `advisor.once.homeport.${id}`, `advisor.stopwait.${id}.SM1`])
    l.sql.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?)').run(key, '{}', at);
  for (const key of [`advisor/media/${id}/media1.jpg`, 'advisor/derived/media1/public.jpg', `advisor/exports/${id}/export.json`]) l.bucket.store.add(key);
  const needles = [id, phone_hash, phone_enc, 'media1', '5555550101'];
  assert.ok(traces(l.sql, needles).length >= 4, 'the seeded person is in several tables');

  assert.deepEqual(await l.say('forget me'), [t('en', 'forget_ask')]);
  assert.ok(l.contact(), 'asking deletes nothing');
  assert.deepEqual(await l.say('DELETE'), [t('en', 'forget_done')]);
  assert.deepEqual(traces(l.sql, needles), []);
  assert.deepEqual([...l.bucket.store], []);
  // The same number is a new person: the welcome again, under another id.
  assert.equal((await l.say('HELP'))[0], t('en', 'welcome'));
  assert.notEqual(l.contact().id, id);
});

dbTest('a DELETE more than 24 hours after FORGET ME deletes nothing', async () => {
  const l = line();
  await l.say('HELP');
  const {id} = l.contact();
  await l.say('forget me');
  l.wait(DAY);
  assert.ok(!(await l.say('DELETE')).includes(t('en', 'forget_done')));
  assert.equal(l.contact().id, id);
});

dbTest('ADVISOR_GLOBAL_DAILY_COLD is one cap across link codes, crew invitations and admin invites; 0 stops them all; a new day resets it', async () => {
  const {sql, db} = advisorDatabase(), keys = await deriveKeys(KEY);
  const ask = async (kind, n, cap, now = T0) => checkOutbound(db, {globalDailyCold: cap, coldInvites: true}, {kind, recipientHash: await phoneHash(keys, `+1805555${n}`), origin: `from-${n}`, now});
  for (const [kind, n] of [['link_code', 1001], ['crew_invite', 1002], ['admin_invite', 1003]]) {
    assert.deepEqual(await ask(kind, n, 0), {ok: false, reason: 'global'}, `${kind} with a cap of 0`);
    const verdict = await ask(kind, n, 3);
    assert.deepEqual([verdict.ok, verdict.cold], [true, true], kind);
    assert.equal(await verdict.commit(), true);
  }
  assert.equal(sql.prepare('SELECT count FROM request_limits WHERE id=?').get(coldKey(Math.floor(T0 / DAY))).count, 3);
  for (const kind of ['link_code', 'crew_invite', 'admin_invite']) assert.deepEqual(await ask(kind, 1004, 3), {ok: false, reason: 'global'}, kind);
  assert.equal((await ask('link_code', 1004, 3, T0 + DAY)).ok, true);
});

dbTest('the per-person cap: one notice a day, HELP and STOP still answered past it', async () => {
  const l = line({ADVISOR_DAILY_MESSAGES_PER_CONTACT: '2'});
  await l.say('hello there'); await l.say('hello again');
  const third = await l.say('one more');
  assert.equal(third.length, 1);
  assert.equal(l.sql.prepare("SELECT intent FROM advisor_messages WHERE direction='in' ORDER BY created_at DESC LIMIT 1").get().intent, 'capped');
  assert.deepEqual(await l.say('and another'), [], 'the notice goes once a day');
  assert.deepEqual(await l.say('HELP'), [t('en', 'welcome'), "Here's my contact card.", t('en', 'help')], 'no AI key here, so nothing before this was a real answer and the welcome is still owed');
  assert.deepEqual(await l.say('STOP'), [t('en', 'stop_done')]);
});

dbTest('the language follows the person: one Spanish message is answered in Spanish, two in a row are remembered, and English switches back', async () => {
  const l = line();
  assert.equal((await l.say('hola, ¿qué está picando en Morro Bay?'))[0], t('es', 'welcome'));
  assert.equal(l.contact().language, 'en', 'one message does not change the stored language');
  await l.say('¿y cómo está el viento para mañana?');
  assert.equal(l.contact().language, 'es');
  assert.deepEqual(await l.say('forget me'), [t('es', 'forget_ask')], 'an English command keeps the stored language');
  await l.say('what is the wind like for the weekend?'); await l.say('and what are the best days for this week?');
  assert.equal(l.contact().language, 'en');
});

dbTest('a webhook with a near-miss token is refused on every inbound path and stores nothing', async () => {
  const l = line(), body = l.webhook('STOP');
  for (const token of ['x', TOKEN.slice(0, -1), `${TOKEN}a`, TOKEN.toUpperCase(), `${TOKEN}%00`, 'undefined', 'null'])
    for (const path of ['bluebubbles', 'twilio', 'twilio-status']) {
      const response = await quiet(() => worker.fetch(new Request(`https://skippercast.com/api/advisor/inbound/${path}/${token}`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}), l.env));
      assert.equal(response.status, 401, `${path} ${token}`);
    }
  for (const table of ['advisor_messages', 'advisor_contacts']) assert.equal(l.sql.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, 0, table);
  assert.deepEqual(l.pending, []);
});

dbTest('the same webhook five times at once, and its queue message twice, is one stored text and one reply', async () => {
  const l = line(), once = l.webhook('HELP', 'GUID-SAME');
  const answers = await Promise.all(Array.from({length: 5}, () => l.post(once)));
  assert.deepEqual(answers.map(r => r.status), [200, 200, 200, 200, 200]);
  assert.equal(l.sql.prepare("SELECT COUNT(*) n FROM advisor_messages WHERE direction='in'").get().n, 1);
  assert.equal(l.pending.length, 1);
  const [id] = l.pending;
  await l.deliver(id); await l.deliver(id);
  assert.equal(l.sent.filter(body => body === t('en', 'help')).length, 1);
  assert.equal(l.sent.filter(body => body === t('en', 'welcome')).length, 1);
});

// AGE-6621 (duet #321): FORGET ME after STOP.
const optOut = l => ({...l.sql.prepare('SELECT * FROM advisor_contacts').get()});

dbTest('FORGET ME after STOP erases at once and silently, in every wording, and the number stays opted out', async () => {
  for (const [word, vars, name] of [['FORGET ME', {}, 'bluebubbles'], ['delete my data', {}, 'bluebubbles'], ['olvídame', {}, 'bluebubbles'], ['borra mis datos', {ADVISOR_CHANNEL: 'twilio'}, 'twilio']]) {
    const l = line(vars);
    l.channel.name = name;
    await l.say('HELP');
    l.sql.prepare("UPDATE advisor_contacts SET display_name='Sam Example',home_port='morro-bay',language='es',web_session='websession-hash',targets_json='[\"lingcod\"]'").run();
    await l.say('STOP');
    const {id, phone_hash, phone_enc} = l.contact();
    assert.deepEqual(await l.say(word), [], `${word}: nothing is sent`);
    assert.deepEqual(traces(l.sql, [id, '5555550101', 'Sam Example', 'morro-bay', 'websession-hash', 'lingcod']), [], word);
    assert.deepEqual(traces(l.sql, [phone_hash, phone_enc]), ['advisor_contacts'], `${word}: only the opt-out record keeps the number, encrypted`);
    const {id: newId, last_seen_at, created_at, updated_at, ...row} = optOut(l);
    assert.notEqual(newId, id);
    assert.deepEqual(row, {phone_hash, phone_enc, web_session: null, ig_sid: null, channel: 'sms', role: 'angler', boat_id: null, display_name: null, language: 'en',
      home_port: null, targets_json: null, source: null, status: 'stopped', messages_today: 0, messages_day: null, last_error_notice_at: null, source_post_id: null, fishing_mode: null,
      terms_agreed_at: null, terms_message_id: null, terms_minor_at: null}, word);
    for (const kind of ['link_code', 'crew_invite', 'admin_invite'])
      assert.deepEqual(await checkOutbound(l.db, {globalDailyCold: 50}, {kind, recipientHash: phone_hash, origin: 'someone', now: l.clock()}), {ok: false, reason: 'stopped'}, `${kind} after ${word}`);
    // Still silent, still erasable, and START works as for anyone who stopped.
    assert.deepEqual(await l.say('what is biting?'), []);
    assert.deepEqual(await l.say(word), []);
    assert.equal(l.sql.prepare('SELECT COUNT(*) n FROM advisor_messages').get().n, 0, `${word} again`);
    assert.deepEqual(await l.say('START'), [t('en', 'terms_ask')], 'their agreement was erased too');
    assert.equal(l.contact().status, 'active');
  }
});

dbTest('DELETE after STOP erases only when we asked for it within the last 24 hours', async () => {
  for (const [name, before, erased] of [
    ['asked, then STOP', async l => { await l.say('forget me'); await l.say('STOP'); }, true],
    ['asked, then STOP and a question', async l => { await l.say('forget me'); await l.say('STOP'); await l.say('what is biting?'); }, true],
    ['never asked', async l => { await l.say('STOP'); }, false],
    ['asked, went on talking, then STOP', async l => { await l.say('forget me'); await l.say('HELP'); await l.say('STOP'); }, false],
    ['asked more than a day ago', async l => { await l.say('forget me'); await l.say('STOP'); l.wait(DAY); }, false],
  ]) {
    const l = line();
    await l.say('HELP');
    const {id} = l.contact();
    await before(l);
    assert.deepEqual(await l.say('DELETE'), [], name);
    assert.equal(l.sql.prepare('SELECT COUNT(*) n FROM advisor_contacts WHERE id=?').get(id).n, erased ? 0 : 1, name);
    assert.equal(optOut(l).status, 'stopped', name);
  }
});

dbTest('a STOP that lands while DELETE is being handled survives the erase', async () => {
  const l = line();
  await l.say('HELP');
  await l.say('forget me');
  await l.say('DELETE', {handler: async input => { const result = await runTurn(input); l.sql.prepare("UPDATE advisor_contacts SET status='stopped'").run(); return result; }});
  assert.equal(optOut(l).status, 'stopped');
});

/** Post a text without draining the queue; returns its message id. */
const arrive = async (l, body) => { l.wait(MINUTE); assert.equal((await l.post(l.webhook(body))).status, 200); return l.pending.pop(); };

dbTest('a STOP still waiting, or being handled, when DELETE erases is not lost', async () => {
  for (const [body, status, kept] of [['STOP', 'queued', 'stopped'], [' Stop. ', 'processing', 'stopped'], ['PARAR', 'queued', 'stopped'], ['STOP\u00a0', 'queued', 'stopped'], ['\u2003¡Alto!\ufeff', 'processing', 'stopped'], ['Please stop texting me', 'queued', 'stopped'], ['please stop calling it a cod', 'queued', null], ['STOP', 'done', null]]) {
    const l = line(), name = `${body} ${status}`;
    await l.say('HELP');
    await l.say('forget me');
    const {id, phone_hash} = l.contact(), erase = await arrive(l, 'DELETE'), stop = await arrive(l, body);
    l.sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(l.clock() - 1000), erase);
    l.sql.prepare('UPDATE advisor_messages SET status=?,created_at=? WHERE id=?').run(status, iso(l.clock()), stop);
    // The engine reads the message before this one by time, so the erase must see FORGET ME as the last answered text.
    l.sql.prepare("UPDATE advisor_messages SET intent='forget.ask' WHERE id=?").run(stop);
    if (status === 'done') l.sql.prepare("UPDATE advisor_contacts SET status='active'").run();   // handled, and they came back since
    await l.deliver(erase);
    const row = l.sql.prepare('SELECT id,status FROM advisor_contacts WHERE phone_hash=?').get(phone_hash);
    assert.equal(row?.status ?? null, kept, name);
    assert.notEqual(row?.id, id, name);
    assert.equal(l.sql.prepare('SELECT COUNT(*) n FROM advisor_messages').get().n, 0, name);
    const from = l.sent.length;
    await l.deliver(stop);   // its queue message arrives after the erase: the row is gone
    assert.equal(l.sent.length, from, name);
    if (kept) assert.deepEqual(await checkOutbound(l.db, {globalDailyCold: 50}, {kind: 'crew_invite', recipientHash: phone_hash, origin: 'x', now: l.clock()}), {ok: false, reason: 'stopped'}, name);
  }
});

dbTest('every text the parser reads as STOP is found by the erase, even one that lands between its read and its batch', async () => {
  const {COMMANDS, parseCommand} = await import('../server/advisor/intents.ts'), {forgetContact} = await import('../server/advisor/contacts.ts');
  const words = Object.keys(COMMANDS).filter(word => COMMANDS[word] === 'stop');
  const bodies = words.flatMap(word => [word, `\u00a0${word.toUpperCase()}\u202f`, `\u3000${word.replace(/ /g, '\u00a0 ')}.!`]);
  for (const body of bodies) for (const late of [false, true]) {
    assert.equal(parseCommand(body), 'stop', JSON.stringify(body));
    const {sql, db} = advisorDatabase(), at = iso(T0);
    sql.prepare("INSERT INTO advisor_contacts(id,phone_hash,phone_enc,channel,last_seen_at,created_at,updated_at) VALUES('c1','h','e','sms',?,?,?)").run(at, at, at);
    const add = () => sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,created_at) VALUES('s1','c1','in','sms',?,'queued',?)").run(body, at);
    if (!late) add();
    let tries = 0;
    const raced = new Proxy(db, {get(d, key) { if (key === 'batch') return async s => { if (late && !tries++) add(); return d.batch(s); }; return typeof d[key] === 'function' ? d[key].bind(d) : d[key]; }});
    await forgetContact(raced, undefined, 'c1', new Date(T0));
    assert.equal(sql.prepare("SELECT status FROM advisor_contacts WHERE phone_hash='h'").get()?.status, 'stopped', `${JSON.stringify(body)} late=${late}`);
  }
});

/** forgetContact on a contact with a row in several tables, while `arrivals` land just before its first batches, one each. */
async function eraseRace(arrivals, {status = 'active', channel = 'sms', fail = () => {}} = {}) {
  const {sql, db} = advisorDatabase(), at = iso(T0), {forgetContact} = await import('../server/advisor/contacts.ts');
  sql.prepare("INSERT INTO advisor_contacts(id,phone_hash,phone_enc,channel,status,display_name,last_seen_at,created_at,updated_at) VALUES('c1','h','e','sms',?,'Sam Example',?,?,?)").run(status, at, at, at);
  const add = (id, body) => sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,created_at) VALUES(?,'c1','in',?,?,'queued',?)").run(id, channel, body, at);
  add('delete', 'DELETE');
  let batches = 0;
  const raced = new Proxy(db, {get(d, key) { if (key === 'batch') return async s => { const body = arrivals[batches++]; if (body !== undefined) add(`late${batches}`, body); fail(batches); return d.batch(s); }; return typeof d[key] === 'function' ? d[key].bind(d) : d[key]; }});
  const erase = () => forgetContact(raced, undefined, 'c1', new Date(T0));
  return {sql, erase, count: table => sql.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, contact: () => sql.prepare('SELECT * FROM advisor_contacts').get(), batches: () => batches};
}

dbTest('an ordinary text that lands between the erase\'s read and its batch opts nobody out, whatever words are in it', async () => {
  const {COMMANDS, parseCommand} = await import('../server/advisor/intents.ts');
  const words = Object.keys(COMMANDS).filter(word => COMMANDS[word] === 'stop');
  for (const body of ['what is biting this weekend', 'please stop calling it a cod', 'can I cancel my trip?', 'quitting time is 5', 'salto', 'DELETE', '', ...words.flatMap(word => [`${word} at noon`, `re${word}`, `is it ${word}?`])]) {
    assert.notEqual(parseCommand(body), 'stop', body);
    const race = await eraseRace([body]), result = await race.erase();
    assert.equal(race.batches(), 2, `${body}: read again, then erased`);
    assert.deepEqual([race.count('advisor_contacts'), race.count('advisor_messages')], [0, 0], `${body}: erased, with no opt-out record`);
    assert.deepEqual([result.contact, result.messages], [1, 2], `${body}: the counts are those of the batch that committed`);
  }
});

dbTest('several texts landing during the erase are each judged; one STOP among them is kept', async () => {
  for (const [arrivals, kept] of [[['what is biting this weekend', 'STOP'], 'stopped'], [['¡Alto!\u00a0', 'the end of the pier'], 'stopped'], [['one', 'two at the end', 'three'], undefined]]) {
    const race = await eraseRace(arrivals);
    await race.erase();
    assert.equal(race.contact()?.status, kept, arrivals.join(' | '));
    assert.ok(!JSON.stringify(race.contact() ?? {}).includes('Sam Example') && race.count('advisor_messages') === 0);
  }
  const stopped = await eraseRace(['what is biting this weekend'], {status: 'stopped'});
  await stopped.erase();
  assert.equal(stopped.contact().status, 'stopped', 'already stopped stays stopped');
  const comment = await eraseRace(['STOP'], {channel: 'instagram_comment'});
  await comment.erase();
  assert.deepEqual([comment.count('advisor_contacts'), comment.batches()], [0, 1], 'a public comment is never a command');
});

dbTest('an erase that cannot commit changes nothing, and says so', async () => {
  const busy = await eraseRace(Array.from({length: 9}, (_, i) => `text ${i}`));
  await assert.rejects(busy.erase());
  assert.deepEqual([busy.batches(), busy.contact().status, busy.contact().display_name], [5, 'active', 'Sam Example'], 'it gives up after five tries');
  const down = await eraseRace([], {fail: () => { throw Error('D1_ERROR: storage timeout'); }});
  await assert.rejects(down.erase(), /storage timeout/);
  assert.deepEqual([down.batches(), down.count('advisor_messages'), down.contact().status], [1, 1, 'active'], 'a database failure is not retried here');
});

dbTest('two DELETEs at once erase once, and a STOP before either is kept', async () => {
  for (const stop of [false, true]) {
    const l = line();
    await l.say('HELP');
    await l.say('forget me');
    const {id, phone_hash} = l.contact(), first = await arrive(l, 'DELETE'), second = await arrive(l, 'DELETE');
    for (const m of [first, second]) l.sql.prepare("UPDATE advisor_messages SET created_at=?,intent='forget.ask' WHERE id=?").run(iso(l.clock()), m);
    if (stop) { const waiting = await arrive(l, 'STOP'); l.sql.prepare("UPDATE advisor_messages SET created_at=?,intent='forget.ask' WHERE id=?").run(iso(l.clock() - 1), waiting); }
    await Promise.all([l.deliver(first), l.deliver(second)]);
    const left = l.sql.prepare('SELECT id,status FROM advisor_contacts WHERE phone_hash=?').all(phone_hash).map(r => ({...r}));
    assert.deepEqual(left.map(r => r.status), stop ? ['stopped'] : [], `STOP waiting: ${stop}`);
    assert.deepEqual(traces(l.sql, [id]), []);
  }
});

dbTest('FORGET ME while an earlier text is still being answered: nothing more is sent, and nothing is kept under the erased id', async () => {
  for (const name of ['a STOP waits for a text already on its way', 'an answer is still being written']) {
    const l = line(), stop = /STOP/.test(name);
    await l.say('HELP');
    const {id, phone_hash} = l.contact();
    if (!stop) l.sql.prepare("UPDATE advisor_contacts SET status='active'").run();
    else l.sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,send_until,created_at) VALUES('onway',?,'out','imessage','x','sending',?,?)").run(id, iso(l.clock() + 2 * MINUTE), iso(l.clock()));
    const earlier = await arrive(l, stop ? 'STOP' : 'what is biting?'), from = l.sent.length;
    let erased = false;
    const erase = async () => { if (!erased) { erased = true; if (!stop) await l.say('STOP'); await l.say('FORGET ME'); } };
    await l.deliver(earlier, stop ? {sleep: erase} : {handler: async () => { await erase(); return {actions: [{type: 'send_text', text: 'Lingcod are on the reefs.'}], intent: 'chat'}; }});
    assert.ok(erased, `${name}: the erase ran in between`);
    assert.deepEqual(l.sent.slice(from), stop ? [] : [t('en', 'stop_done')], name);
    assert.deepEqual(traces(l.sql, [id]), [], name);
    assert.equal(l.sql.prepare('SELECT status FROM advisor_contacts WHERE phone_hash=?').get(phone_hash).status, 'stopped', name);
  }
});

dbTest('a text that arrives while the erase commits is stored under the contact that is left, never the erased id', async () => {
  for (const [status, kept] of [['stopped', 'stopped'], ['active', 'active']]) {
    const l = line();
    await l.say('HELP');
    l.sql.prepare('UPDATE advisor_contacts SET status=?').run(status);
    const {id, phone_hash} = l.contact(), {forgetContact} = await import('../server/advisor/contacts.ts');
    // Erase between the inbound path's contact read and its write.
    let once = true;
    const env = {...l.env, DB: new Proxy(l.db, {get(db, key) {
      if (key === 'batch') return async statements => { if (once) { once = false; await forgetContact(l.db, undefined, id, new Date(l.clock())); } return db.batch(statements); };
      return typeof db[key] === 'function' ? db[key].bind(db) : db[key];
    }})};
    const message = {channel: 'imessage', providerId: 'RACE', from: PHONE, text: 'my boat is at the dock', receivedAt: iso(l.clock()), media: [{providerRef: 'ref', mime: 'image/jpeg', bytes: 1}]};
    const stored = await storeInbound(env, message, new Date(l.clock()));
    assert.equal(once, false);
    assert.deepEqual(traces(l.sql, [id]), [], status);
    const row = l.sql.prepare('SELECT * FROM advisor_contacts WHERE phone_hash=?').get(phone_hash);
    assert.equal(row.status, kept);
    assert.deepEqual({...l.sql.prepare('SELECT id,contact_id FROM advisor_messages').get()}, {id: stored, contact_id: row.id});
    assert.equal(l.sql.prepare('SELECT contact_id FROM advisor_media').get().contact_id, row.id);
    assert.equal(await storeInbound(env, message, new Date(l.clock())), null, 'a second delivery is still a duplicate');
  }
});

dbTest('a public Instagram comment never erases, and an erased Instagram or web contact leaves no row', async () => {
  for (const [channel, column, left] of [['instagram_comment', 'ig_sid', 1], ['instagram_dm', 'ig_sid', 0], ['web', 'web_session', 0]]) {
    const l = line(), at = iso(T0);
    l.sql.prepare(`INSERT INTO advisor_contacts(id,${column},channel,status,last_seen_at,created_at,updated_at) VALUES('c1','17841400000000001',?,'stopped',?,?,?)`).run(channel === 'web' ? 'web' : 'instagram_dm', at, at, at);
    l.sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,created_at) VALUES('m1','c1','in',?,'forget me','queued',?)").run(channel, at);
    await l.deliver('m1');
    assert.equal(l.sql.prepare('SELECT COUNT(*) n FROM advisor_contacts').get().n, left, channel);
    assert.deepEqual(l.sent, [], channel);
  }
});
