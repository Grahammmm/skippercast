// Text Advisor engine (server/advisor/engine.ts; docs/plans/text-advisor/04-advisor-engine.md):
// stage 0 guards and stage 1 commands (table-driven, no fetcher), language
// detection (en/es table and the two-in-a-row switch), stage 2 flows (upload
// link, media-only, the text admin fallback, the web phone link), the model
// turn against recorded Messages API responses (tests/fixtures/advisor/engine/*.json:
// the six few-shots, rules_without_tool, tool_loop, pause_turn, HTTP 529), the
// post-processing helpers, the consumer's new appliers (STOP/START, forget,
// export and its route, send_file, notifyAdmin) and the golden conversations
// 1-9 of 11 (tests/fixtures/advisor/engine/conversations/*.json). Offline:
// real migrations in node:sqlite, a memory R2, a fake fetcher.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {advisorDatabase, sayYes, sqliteUnavailable} from './_advisor_d1.mjs';
import {memoryBucket} from './_advisor_r2.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const engine = await import('../server/advisor/engine.ts');
const {runTurn, engineHandler, rulesGuard, statesRuleNumber, stripMarkdown, capReply, buildMessages, STAGE_TWO_FLOWS, MAX_TOOL_ROUNDS, MAX_TOKENS} = engine;
const {systemPrompt} = await import('../server/advisor/prompts/system.ts');
const {detectLanguage, chooseLanguage, parseCommand, optOutLanguage, COMMANDS} = await import('../server/advisor/intents.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');
const {consumeAdvisor, runInline, notifyAdmin, ADVISOR_QUEUE_NAME, SEND_MS, SEND_SKEW_MS, STOP_POLL_MS} = await import('../server/advisor/consumer.ts');
const {MARK_HANDOFF} = await import('../server/advisor/channels/claim.ts');
const {storeInbound} = await import('../server/advisor/inbound.ts');
const {t} = await import('../server/advisor/strings.ts');
const {deriveKeys, phoneHash, encryptPhone, reviewId} = await import('../server/advisor/contacts.ts');
const {sha256, outboundId} = await import('../server/advisor/ids.ts');
const {verifyExportToken, mintExportToken, exportKey} = await import('../server/advisor/exports.ts');
const {linkKey} = await import('../server/advisor/tools/offer_text_link.ts');
const {default: worker} = await import('../server/index.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const T0 = Date.parse('2026-10-03T17:00:00Z');   // Saturday 10:00 in Morro Bay
const ON = {TEXT_ADVISOR_ENABLED: 'true'};
const KEY = Buffer.alloc(32, 7).toString('base64');
const ADMIN_ID = 'admin-contact-1';
const quiet = async fn => { const saved = {log: console.log, warn: console.warn, error: console.error}, lines = []; console.log = console.warn = console.error = (...a) => lines.push(a.join(' ')); try { return {value: await fn(), lines}; } finally { Object.assign(console, saved); } };
const iso = ms => new Date(ms).toISOString();

// ---- fixtures ------------------------------------------------------------------------

/** A database with one contact. */
function setup({contact = {}, env = {}} = {}) {
  const {sql, db} = advisorDatabase();
  const c = {id: 'c1', phone_hash: 'h1', phone_enc: 'ENC', web_session: null, channel: 'imessage', role: 'angler', language: 'en', status: 'active', home_port: null, boat_id: null, display_name: null, ...contact};
  sql.prepare(`INSERT INTO advisor_contacts(id,phone_hash,phone_enc,web_session,channel,role,language,status,home_port,boat_id,display_name,last_seen_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(c.id, c.phone_hash, c.phone_enc, c.web_session, c.channel, c.role, c.language, c.status, c.home_port, c.boat_id, c.display_name, iso(T0), iso(T0), iso(T0));
  return {sql, db, env: {...ON, DB: db, ADVISOR_NUMBER: '+15555550199', ...env}};
}
let seq = 0;
/** Store an inbound message for a contact; returns the row. `ago` minutes before T0. */
function inbound(sql, body, {contact = 'c1', ago = 0, media = null, intent = null, status = 'processing', channel} = {}) {
  const id = `in${++seq}`, ch = channel ?? sql.prepare('SELECT channel FROM advisor_contacts WHERE id=?').get(contact)?.channel ?? 'imessage';
  sql.prepare(`INSERT INTO advisor_messages(id,contact_id,direction,channel,provider_id,body,media_json,intent,status,created_at) VALUES(?,?,'in',?,?,?,?,?,?,?)`)
    .run(id, contact, ch, `p-${id}`, body, media ? JSON.stringify(media) : null, intent, status, iso(T0 - ago * 60000));
  return sql.prepare('SELECT * FROM advisor_messages WHERE id=?').get(id);
}
/** The same as a text from c1's phone through the real store (inbound.ts), where an opt-out takes effect; returns its id. */
async function arrives(sql, env, body, media = []) {
  const number = '+1555' + '5550143';
  sql.prepare("UPDATE advisor_contacts SET phone_hash=? WHERE id='c1'").run(await phoneHash(await deriveKeys(KEY), number));
  return storeInbound({...env, ADVISOR_PHONE_KEY: KEY}, {channel: contactRow(sql).channel, providerId: `a-${++seq}`, from: number, text: body, media}, new Date(T0));
}
const contactRow = (sql, id = 'c1') => sql.prepare('SELECT * FROM advisor_contacts WHERE id=?').get(id);
const texts = result => result.actions.filter(a => a.type === 'send_text').map(a => a.text);
/** Mark the contact as seen before (an earlier message), so no welcome is added. */
const seen = sql => inbound(sql, 'earlier', {ago: 60 * 30, status: 'done'});

/** A fake Messages API: replays `responses` in order and records every request body. */
function fakeApi(responses) {
  const requests = [], queue = [...responses];
  return {requests, remaining: () => queue.length, async fetcher(url, init) {
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    assert.equal(init.headers['anthropic-version'], '2023-06-01');
    requests.push(JSON.parse(init.body));
    const next = queue.shift();
    if (!next) throw Error('fake API: no response left');
    return new Response(JSON.stringify(next.body), {status: next.status, headers: {'content-type': 'application/json'}});
  }};
}
const engineFixtures = readdirSync(new URL('./fixtures/advisor/engine/', import.meta.url)).filter(f => f.endsWith('.json')).sort();
const engineFixture = name => read(`./fixtures/advisor/engine/${name}.json`);
// The data tools (TA-E2) read the regional feeds; the engine tests serve the committed
// fixtures (tests/fixtures/feeds/) offline, with the daily feed's NWS alert moved to
// T0's day so the planning case has an advisory in its window.
const ALERT_DAY = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles'}).format(new Date(T0));
function fixtureFeeds() {
  const daily = read('./fixtures/feeds/daily-latest.json'), intel = read('./fixtures/feeds/intelligence.json');
  daily.generated_at = new Date(T0 - 3600000).toISOString();   // SCA-059: a current feed at T0
  for (const source of Object.values(daily.sources)) for (const a of source?.data?.alerts ?? [])
    for (const k of ['sent', 'effective', 'onset', 'expires', 'ends']) if (typeof a[k] === 'string') a[k] = ALERT_DAY + a[k].slice(10);
  return async url => /intelligence\.json$/.test(url) ? intel : /latest\.json$/.test(url) ? daily : Promise.reject(Error(`no fixture for ${url}`));
}
const run = (env, contact, message, deps = {}) => runTurn({env, contact, message, now: T0, deps: {sleep: async () => {}, clock: () => T0, feeds: fixtureFeeds(), ...deps}});

// ---- stage 0 --------------------------------------------------------------------------

dbTest('stage 0: soft switch, blocked and stopped contacts get nothing and no model call', async () => {
  const api = fakeApi([]);
  const cases = [
    {name: 'replies off', env: {ADVISOR_REPLIES_ENABLED: 'false'}, contact: {}, intent: 'held'},
    {name: 'blocked', env: {}, contact: {status: 'blocked'}, intent: 'blocked'},
    {name: 'stopped', env: {}, contact: {status: 'stopped'}, intent: 'stopped'},
    {name: 'stopped, HELP', env: {}, contact: {status: 'stopped'}, intent: 'stopped', body: 'HELP'},
  ];
  for (const c of cases) {
    const {sql, env} = setup({contact: c.contact, env: {ANTHROPIC_API_KEY: 'k', ...c.env}});
    const result = await quiet(() => run(env, contactRow(sql), inbound(sql, c.body ?? 'what is biting'), {fetcher: api.fetcher}));
    assert.deepEqual(result.value, {actions: [], intent: c.intent}, c.name);
  }
  assert.equal(api.requests.length, 0);
});

dbTest('stage 0: the daily message cap answers once a day and keeps the counter on the contact; STOP and HELP still work', async () => {
  const {sql, env} = setup({env: {ADVISOR_DAILY_MESSAGES_PER_CONTACT: '3', ANTHROPIC_API_KEY: 'k'}, contact: {home_port: 'morro-bay'}});
  for (let i = 0; i < 3; i++) inbound(sql, `q${i}`, {ago: 10 + i, status: 'done'});
  inbound(sql, 'yesterday', {ago: 60 * 20, status: 'done'});   // 2026-10-02 21:00 local: not today
  const first = await run(env, contactRow(sql), inbound(sql, 'one more'));
  assert.equal(first.intent, 'capped');
  assert.deepEqual(texts(first), ["You've reached today's message limit. In danger? Call 911. Otherwise, ask again tomorrow, or see https://skippercast.com/ports/morro-bay?s=txt Reply STOP to end all texts."]);
  assert.deepEqual([contactRow(sql).messages_today, contactRow(sql).messages_day], [4, '2026-10-03']);
  const second = await run(env, contactRow(sql), inbound(sql, 'and another'));
  assert.deepEqual(second, {actions: [], intent: 'capped'}, 'the capped reply goes out once a day');
  assert.equal((await run(env, contactRow(sql), inbound(sql, 'HELP'))).intent, 'help', 'HELP works past the cap');
  assert.equal((await run(env, contactRow(sql), inbound(sql, 'stop'))).intent, 'stop', 'STOP works past the cap');
});

// AGE-6621: several texts at once are stored before the first is handled, and the queue does not keep their order.
dbTest('stage 0: in a burst across the daily cap, the messages under it are answered and the limit is said once, in any order', async () => {
  for (const order of [[0, 1, 2, 3], [3, 2, 1, 0], [2, 0, 3, 1]]) {
    const {sql, env} = setup({env: {ADVISOR_DAILY_MESSAGES_PER_CONTACT: '2'}}), burst = order.map(() => inbound(sql, 'any lingcod around the rock?')), said = [];
    seen(sql);
    for (const i of [...order, order[0]]) {   // the first comes back for a retry
      const r = await run(env, contactRow(sql), burst[i]);
      said[i] = [r.intent, texts(r).filter(text => text !== t('en', 'welcome')).length];
      assert.equal(contactRow(sql).messages_today, 4, 'the admin count is all of today, whichever is handled last');
    }
    assert.deepEqual(said, [['unconfigured', 1], ['unconfigured', 1], ['capped', 1], ['capped', 0]], order.join());
  }
});

dbTest('stage 3 caps: per-contact LLM cap answers once; the global cap answers "swamped"; neither calls the model', async () => {
  const api = fakeApi([]);
  const one = setup({env: {ANTHROPIC_API_KEY: 'k', ADVISOR_DAILY_LLM_PER_CONTACT: '0'}});
  seen(one.sql);
  // TA-A1: a plain "what is biting" is answered by the pre-router without a chat call, so the caps are tested on a question that needs the model.
  const capped = await run(one.env, contactRow(one.sql), inbound(one.sql, 'any lingcod around the rock?'), {fetcher: api.fetcher});
  assert.equal(capped.intent, 'capped'); assert.equal(texts(capped).length, 1);
  assert.deepEqual((await run(one.env, contactRow(one.sql), inbound(one.sql, 'again?'), {fetcher: api.fetcher})).actions, []);
  const all = setup({env: {ANTHROPIC_API_KEY: 'k', ADVISOR_GLOBAL_DAILY_LLM: '0'}});
  seen(all.sql);
  const swamped = (await quiet(() => run(all.env, contactRow(all.sql), inbound(all.sql, 'any lingcod around the rock?'), {fetcher: api.fetcher}))).value;
  assert.equal(swamped.intent, 'global_cap');
  assert.deepEqual(texts(swamped), ["I'm swamped right now. In danger? Call 911. Otherwise, try again in a bit, or see https://skippercast.com/?s=txt Reply STOP to end all texts."]);
  assert.equal(api.requests.length, 0);
  // AGE-6621: someone new hears who we are, the rates and how to stop even then.
  const fresh = setup({contact: {channel: 'sms'}, env: {ADVISOR_CHANNEL: 'twilio', ANTHROPIC_API_KEY: 'k', ADVISOR_GLOBAL_DAILY_LLM: '0'}});
  const first = texts((await quiet(() => run(fresh.env, contactRow(fresh.sql), inbound(fresh.sql, 'any lingcod around the rock?'), {fetcher: api.fetcher}))).value);
  assert.deepEqual([first[0], first.at(-1)], [t('en', 'welcome'), "I'm swamped right now. In danger? Call 911. Otherwise, try again in a bit, or see https://skippercast.com/?s=txt Reply STOP to end all texts."]);
  const counter = all.sql.prepare("SELECT count FROM request_limits WHERE id LIKE 'global:advisor-llm:%'").get();
  assert.equal(counter.count, 1, 'the request_limits UPSERT counted the attempt');
});

// Hardening (threat model § 9.3): the web chat's own budget.
const okTurn = () => ({status: 200, body: {content: [{type: 'text', text: 'Lingcod are on the reefs.'}], stop_reason: 'end_turn', usage: {input_tokens: 1, output_tokens: 1}}});
let webSeq = 0;
/** A brand-new web visitor (a fresh cookie, so a fresh contact) and its first message. */
function webVisitor(sql) {
  const id = `web${++webSeq}`;
  sql.prepare(`INSERT INTO advisor_contacts(id,web_session,channel,role,language,status,last_seen_at,created_at,updated_at) VALUES(?,?,'web','angler','en','active',?,?,?)`).run(id, `s${id}`.padEnd(64, '0'), iso(T0), iso(T0), iso(T0));
  return {contact: contactRow(sql, id), message: inbound(sql, 'any lingcod around the rock?', {contact: id})};
}
const webTurn = (env, sql, api, ipHash) => { const v = webVisitor(sql); return quiet(() => runTurn({env, ...v, now: T0, ipHash, deps: {sleep: async () => {}, clock: () => T0, feeds: fixtureFeeds(), fetcher: api.fetcher}})).then(r => r.value); };

dbTest('web budget: fresh cookies from one address stop at ADVISOR_DAILY_LLM_PER_IP model turns; another address is unaffected', async () => {
  const api = fakeApi(Array.from({length: 3}, okTurn));
  const {sql, env} = setup({env: {ANTHROPIC_API_KEY: 'k', ADVISOR_DAILY_LLM_PER_IP: '2'}});
  const intents = [];
  for (let i = 0; i < 4; i++) intents.push((await webTurn(env, sql, api, 'ip-one')).intent);
  assert.deepEqual(intents, ['chat', 'chat', 'capped', 'capped'], 'a new cookie does not reset the cap');
  assert.equal(api.requests.length, 2, 'no model call past the cap');
  assert.equal((await webTurn(env, sql, api, 'ip-two')).intent, 'chat');
  assert.equal(advisorSettings({}).dailyLlmPerIp, 30);
});

dbTest('web budget: the daily message cap also holds per address on the web', async () => {
  const {sql, env} = setup({env: {ADVISOR_DAILY_MESSAGES_PER_CONTACT: '2'}});
  const intents = [];
  for (let i = 0; i < 4; i++) { const r = await webTurn(env, sql, fakeApi([]), 'ip-msgs'); intents.push([r.intent, texts(r).length]); }
  assert.deepEqual(intents, [['unconfigured', 1], ['unconfigured', 1], ['capped', 1], ['capped', 0]], 'one "limit" line, then silence');
});

dbTest('web budget: ADVISOR_GLOBAL_DAILY_LLM_WEB stops web turns while texts keep their share of the global cap', async () => {
  const api = fakeApi(Array.from({length: 4}, okTurn));
  const {sql, env} = setup({env: {ANTHROPIC_API_KEY: 'k', ADVISOR_GLOBAL_DAILY_LLM_WEB: '2', ADVISOR_GLOBAL_DAILY_LLM: '4'}});
  seen(sql);
  const web = [];
  for (let i = 0; i < 4; i++) web.push((await webTurn(env, sql, api, `ip-${i}`)).intent);
  assert.deepEqual(web, ['chat', 'chat', 'global_cap', 'global_cap'], 'the web share runs out, from any address');
  // The text channel still has ADVISOR_GLOBAL_DAILY_LLM minus the web share.
  const text = [];
  for (let i = 0; i < 3; i++) text.push((await quiet(() => run(env, contactRow(sql), inbound(sql, `any lingcod near the rock ${i}?`), {fetcher: api.fetcher}))).value.intent);
  assert.deepEqual(text, ['chat', 'chat', 'global_cap']);
  assert.equal(api.requests.length, 4);
  assert.equal(advisorSettings({}).globalDailyLlmWeb, 400);
});

// ---- stage 1 ----------------------------------------------------------------------------

test('commands table: every 04 word in en and es, exact match after trim and lower-case', () => {
  const table = {
    stop: ['stop', 'STOP', ' Stop. ', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'optout', 'Opt out', 'opt-out', 'alto', 'parar'],
    start: ['start', 'unstop', 'yes', 'empezar'],
    help: ['help', 'HELP', 'ayuda', '?'],
    forget: ['forget me', 'Forget  me', 'delete my data', 'olvídame', 'borra mis datos'],
    delete: ['delete', 'DELETE', 'borrar'],
    export: ['send me my data', 'export', 'mis datos'],
    upload_link: ['send me a link', 'link'],
  };
  for (const [command, words] of Object.entries(table)) for (const w of words) assert.equal(parseCommand(w), command, w);
  // AGE-6621: the seven opt-out words a texter must honour (47 CFR 64.1200(a)(10)).
  for (const w of ['stop', 'quit', 'end', 'revoke', 'opt out', 'cancel', 'unsubscribe']) assert.equal(parseCommand(w), 'stop', w);
  // These already mean something else (a report withdrawn, a place).
  for (const w of ['cancelar', 'baja']) assert.equal(parseCommand(w), null, w);
  for (const w of ['help me rig for lingcod', 'stopping by', 'yes I want to go Saturday', '', 'end of the season']) assert.equal(parseCommand(w), null, w);
  assert.ok(Object.keys(COMMANDS).length >= 25);
});

test('only a plain yes agrees to the terms; whatever else a text says or asks, the person is asked again', async () => {
  const {agrees, nearlyAgrees} = await import('../server/advisor/terms.ts');
  const yes = ['YES', 'Yes!', 'Y', 'yep', 'Yeah', 'YESSS', 'Yes please', 'yes thank you', 'Yes sir', 'ok yes', 'Yes, I agree', 'Yes I do', 'yes I am', 'Yes of course', "yes I'm over 18", "Yes, I'm at least 18", 'Yes I am 18 or older and agree to your terms', 'I agree', 'agreed', 'yes 45', 'yes 18+', '\u201cYES\u201d', 'yes \u{1F91D}', 'Yes to both', 'yes. Thanks',
    "I'm 27. Yes to the terms.", "Yep I'm old enough & I accept", "I'm over 21 and I agree to the terms", 'SÍ', 'si, gracias', 'Sí, claro', 'Sí, estoy de acuerdo', 'soy mayor de edad y acepto los términos'];
  const no = ['', 'ok', 'sure', '18', 'I am 18', 'yesterday', 'start', 'yes or no', 'yeah no', "yeah I'm good", "y'all got halibut?", 'y not', 'si hay pescado', 'si puedo', 'yes \u274C', 'yes \u672A\u6210\u5E74', 'Ya, gracias', 'ya por favor', 'ya',
    // A question, whatever it is about: nobody can list the ones that hold a doubt.
    'yes?', 'Yes. ?', '¿Sí?', 'yes\uFF1F', 'yes ok?', 'I agree?', 'do I agree', 'yes do i', 'yes is this ok', 'Yes. What is this?', 'yes how old do I have to be', 'Yes. Is 17 ok?', 'yes can i ask my dad', 'yes can i think about it', 'yes is there a way to read it first', 'Is it free? Yes then', 'YES. What time is low at Pillar Point on Sunday?', 'yes what is biting', 'Sí, ¿hay halibut en Avila?',
    // A child, or somebody else's yes.
    'yes I am 16', 'Yes. 16', 'yes, 17 here', "Yes. I'm fifteen", 'yes almost 18', 'yes in 2 months', 'yes in 20 years', 'yes for my son', 'my wife said yes', 'Yes, my mom said ok', 'yes my dad is 45',
    // Half of it, a condition, a doubt, or taken back.
    'yes to 18', 'Yes to over 18', 'yes to the policy', 'yes all 22 of them', 'yeah that 18 or this 20', 'Yes to 18, no to the terms', 'I agree to the privacy policy', 'yes to privacy', 'yes to the first part', 'yes if its free', 'yes once I read them', 'yes when I get home', 'yes i can wait', 'Yes. Just kidding', 'yes. no', 'yes\nactually wait', 'Yes. Not really', 'Yes of course not', 'I agree to nothing', 'I agree that the terms need work', 'yes wrong number', 'yes leave me alone',
    // Clear to a person, but in more words than the rule reads: one more text asks them for the word.
    'I am 68 years old and agree to the terms, thanks captain', 'Yes to the whole thing', "I'm 42 and fine with the terms", 'no problem, yes', 'Yes. Heading out of Morro Bay tomorrow'];
  for (const text of yes) assert.equal(agrees(text), true, text);
  for (const text of no) assert.equal(agrees(text), false, text);
  for (const text of ['yes if its free', 'Yes to the whole thing', "I'm 42 and fine with the terms", 'yes what is biting', 'YES?', 'Sí?', 'Sí, claro?', 'ya']) assert.equal(nearlyAgrees(text), true, text);
  for (const text of ['what is biting', 'yeah no', "I don't agree", 'si hay pescado', 'Ya, gracias', 'no thanks']) assert.equal(nearlyAgrees(text), false, text);
});

test('which texts say that the person is under 18', async () => {
  const {saysUnder18} = await import('../server/advisor/terms.ts');
  for (const text of ["I'm 15", 'im 16 years old', 'yes I am 16', 'Yes. I am only 17', "hi, i'm 14 and I want to fish", '15 yo here', 'I am under 18', "I'm not 18 yet", 'im a minor', 'Im fifteen', 'tengo 15 años', 'soy menor de edad',
    '17', 'no, 15', '17 rn', "I'm 17 rn", "I'm 17 and a half", "I'm 16 going on 17", 'not 18 yet sorry', 'not quite 18', 'almost 18', "I'll be 18 in June", 'turning 18 next week', "I'm 18 in two weeks", "I'm in 8th grade", 'im a sixth grader', 'Yes. Is 17 ok?', "what if I'm 16?", 'Tengo 16', 'no, tengo dieciséis', 'no tengo 18', 'cumplo 18 en junio', 'im 17 til august', 'Almost 16 and yes to the terms!', "Where do I put that I'm thirteen?", "I'm only 14 is that ok", "i'm 12 can i still use it", 'im a freshman in high school', '17 but my dad fishes', 'Hi. 9 years old', "I'm 9 years old", "No, I'm 9"]) assert.equal(saysUnder18(text), true, text);
  for (const text of ["I'm 18", 'im 27', "I'm 15 miles out", 'im 12 miles off avila', 'im 17 and a half miles out', '17 and a half miles', 'my son is 15', 'my 12 year old wants to come', "I'm under the bridge", '5', '15 and gusting', 'under 18 inches', 'not 18 feet', "I'll be 18 miles out", 'we have 12 people', 'tengo 15 pescados', "I'm not sure", 'my daughter is turning 18', '15 but windy', 'almost 15 feet', "where I'm 12 miles out", "I'm a first grade teacher", "I'm in high school", "I'm not 18, I'm 45", 'not 17', 'is 15 knots ok', 'no tengo carnada', 'YES', '',
    "What's the rockfish limit, 10?", 'My son, 12, wants to go. Any halibut?', 'Halibut is 22 inches, not 18, right?', '10 years and still no halibut from this pier', "I'm 3 so far, what is the limit?", "I'm 4, limit is 10?", "I'm 12 and 3 to go", "I'm 12 so far",
    'Tengo 12 y quiero saber si puedo sacar más', 'He is 9 years old, does he need a license?', 'Two rods. 9 years old, both of them']) assert.equal(saysUnder18(text), false, text);
});

test('an opt-out in other words is STOP; fishing talk, photo consent and questions with the same words are not', () => {
  const optOut = {
    en: ['Please stop', 'stop, thanks', 'Stop texting me!', 'stop texting me please', 'quit messaging us', 'Stop sending me these messages', 'stop all texts', 'Don’t text me again',
      'do not contact me', 'No more texts.', 'I want to unsubscribe', 'unsubscribe me', 'please opt me out', 'remove me from your list', 'Take me off this list', 'leave me alone',
      'Can you stop texting me?', 'could you please take me off your list?', 'Please stop texting me?', 'would you stop', "I don't want any more texts", 'I do not want to receive these messages anymore',
      'quit please', 'Cancel, please', 'please end', 'revoke please', 'stopall please', 'Stop all', 'STOP STOP', 'stop stop stop!!', 'STOP?', 'unsubscribe?', 'opt out?',
      // Duet's review of #4735: each of these got a fishing answer.
      'STOP. Do not text me again.', 'Stop, no more texts', 'Stop texting my phone', 'unsubscribe from texts', 'Stop please stop', 'I said stop',
      'Stop.\nDo not contact this number again!', 'please, stop texting me, thanks', 'opt out of these messages'],
    es: ['Darme de baja', 'quiero darme de baja', 'dame de baja por favor', 'Alto, por favor', 'Deja de escribirme', 'dejen de mandarme mensajes', 'No me escribas más', 'no me mandes mas mensajes',
      'ya no me envíen mensajes', 'No más mensajes', 'no quiero recibir más mensajes', 'Ya no quiero mensajes', 'Alto. No me escribas más, gracias'],
  };
  for (const [language, texts] of Object.entries(optOut)) for (const text of texts) {
    assert.equal(parseCommand(text), 'stop', text);
    assert.equal(optOutLanguage(text), language, text);
  }
  for (const text of ['stop by the dock at noon', 'where do I stop for bait', 'no more wind please', 'no more rockfish', 'stop sending the rockfish report to my deckhand', "don't stop texting me",
    'stop posting my photos', 'Stop, the bite is on', 'Stop. What time is high tide?', 'We had to stop. No more texts from the deckhand yet', 'thanks', 'please, thanks', '...', 'I said stop at the bait shop', 'unsubscribe from the rockfish', 'how do I stop texts?', 'no more texts?', 'cancel?', 'can you cancel?', 'season end?', 'the bite just quit', 'stop all the rockfish talk', 'can you stop at the bait shop?', 'can you text me the tides?', "I don't want any more rockfish", 'will you message me when it opens?', 'leave me a limit', 'remove me a hook', 'Baja', 'de baja', 'marea baja', 'no más viento', 'no quiero más jurel',
    'no me mandes fotos', 'deja de publicar mis fotos', 'para mañana', 'alto oleaje', '¿Alto?', '']) assert.equal(parseCommand(text), null, text);
});

test('a clear opt-out inside a longer message is STOP; the same words refused, about someone else, or about part of the texts are not', async () => {
  const optOut = {
    en: ['My trip is over so please stop. Thanks!', 'I never signed up. Please stop', 'Too many texts, please stop', 'I want to stop getting these messages', 'I no longer wish to receive messages from you',
      'These texts have to stop!!', 'make the texts stop', 'I revoke my consent to be texted', 'We moved to Ohio, just leave me alone', 'you can stop texting me now, season is over', 'If you dont stop texting me im calling my lawyer',
      'why wont you people quit? stop texting me', 'My number changed, take the number off your texting list', 'please dont text this phone ever again', 'Great info on the lingcod but dont text me anymore',
      'I sold the boat and I dont want any more texts', 'I am no longer interested in getting your messages', 'ok thats enough, unsubcribe me please', 'opt me out of all this', 'Hi, my husband signed me up. Please remove me.', 'No, stop texting me', 'I want zero texts', 'no texts at all please',
      'hey u guys stop txting me ok', 'delete my # please', 'I need you to stop messaging me', 'I told you to stop texting me', 'I said, please stop texting me', 'We are done here, please stop texting me', 'No thanks, stop', 'I asked you to stop', 'Wrong number. Stop.', 'STOP. Thanks, Sam', 'stop\nSent from my phone', 'Please stop and remove me', 'STOP and unsubscribe', 'Please stop reaching out to this number',
      'STOP\n\nSent from my iPhone', 'STOP\r\n\r\nGet Outlook for iOS', 'Stop\nSent via the Samsung Galaxy S22', 'Stop\nDave', 'STOP\nThanks\nDave', "Unsubscribe\n-- \nPat O'Neil Jr.\n(805) 555-0142",
      'do not text', "Don't text.", 'cancel my subscription', "I'm no longer interested", 'No longer interested, thanks',
      // The advisory review of #4825.
      'this is spam, stop', "you're texting me too much, stop", 'unsuscribe', 'unsubcribe', 'Unsubscibe please', 'un-subscribe', 'unsub', 'stopp', 'stpo', 'thanks for the help but please stop texting me', 'Thanks for all your help. Stop', 'I revoke my consent to text me',
      // A reason is not a limit, whatever time or number it names.
      'I sold the boat, please stop', 'You text me twice a day, please stop', 'enough is enough, please stop', 'I dont want to keep getting these, please stop', 'I get these when Im asleep, please stop', 'I signed up for this stuff by mistake, please stop', 'If you can, please stop',
      'From now on, stop texting me', 'Once again, stop texting me', 'Before I report you, stop texting me', 'If I report you will you quit? Please stop texting me', 'stop texting me, for good', 'Stop texting me, for the last time', 'I never asked for this, stop', 'wrong person, stop',
      // Nothing here asks to keep a part.
      'Stop texting me, you keep texting me', 'Text me again and I call my lawyer. Stop texting me', 'Sorry but I want you to stop texting me', 'Stop texting me, but thanks', 'I sold the boat\nThanks, stop', 'Stop texting me or I will report you'],
    es: ['Quiero dejar de recibir mensajes', 'Vendí el barco, déjenme en paz', 'Quítenme de su lista por favor', 'Hola, ya no me escriban, vendí el barco', 'Basta de mensajes, gracias', 'no me vuelvan a mandar mensajes', 'Me pueden dar de baja del servicio?', 'Alto\n\nEnviado desde mi iPhone'],
  };
  for (const [language, texts] of Object.entries(optOut)) for (const text of texts) {
    assert.equal(parseCommand(text), 'stop', text);
    assert.equal(optOutLanguage(text), language, text);
  }
  const refused = ["Please don't ever stop texting me", 'I never asked you to stop texting me', "I don't think you should stop texting me", 'No quiero dejar de recibir mensajes', 'I dont want you to stop texting me', 'please dont cancel my texts', "don't unsubscribe me", 'do not remove my number', 'no dejen de mandarme mensajes', 'no quiero que dejen de mandarme mensajes'];
  const others = ['My wife wants you to stop texting me. She is not on the boat', "A bait shop won't even stop texting me", 'Will the switch stop texting?', 'Mi amigo dice que quiere darse de baja', 'Mi esposa quiere que me den de baja', 'Remove me, Dave is running the boat tomorrow', 'My buddy wont stop texting me about salmon', 'my wife told me to stop texting', 'My son said, "Please stop texting me."', 'they said please stop texting me', 'the deckhand said stop sending him messages', 'I cant stop texting my buddies about this bite', 'the seals wont leave me alone', 'they dont text me back at the landing',
    'I never text while driving, call you later', 'I dont text anymore, just call the landing for me', 'mi compa no deja de mandarme mensajes', 'I dont text', 'remove me from the crew of the Sea Wren', 'take me off the crew list for the Sea Wren'];
  const partly = ['No more texts, just the fishing alerts please', 'Please stop sending texts and keep the weather alerts on', 'No más mensajes, solo alertas del tiempo', 'I revoke consent, for posting boat photos only', 'stop texting me please until the season opens', 'stop texting me, except when a rule changes', 'no more texts please before noon', 'Dont text me before 6am', "don't text me right now, I'm driving", 'no me mandes mensajes ahorita, voy manejando', 'stop texting me at night, mornings are fine', 'dont text me until the wind drops', 'stop sending me the wind for Half Moon Bay, I moved to Morro Bay', 'no me mandes mensajes largos', 'Dont text my crew, just me',
    'too many texts, please stop. Send me weather alerts instead', 'Send me the tides instead. Please stop', 'stop texting me, but if a storm comes give me a call', 'Unsubscribe me. Let me know if rockfish closes', 'Unsubscribe me. Tell me if rockfish closes', 'stop texting me, leave the red ones on', 'No más mensajes. Las alertas del tiempo están bien', 'Deja de escribirme, pero mándame el clima', 'Stop texting me\nJust the tides please'];
  // Reviews of #4825: the request ends the texts, and what follows or comes first keeps some of them. Every way to say STOP.
  const requests = ['Stop texting me', 'No more texts please', 'take me off your list', 'please stop', 'pls unsubscribe', 'stop'];
  const wishes = ['keep weather alerts', 'send weather alerts', 'weather alerts are fine', 'only closures', 'text me if a rule changes', 'I still want the forecast', 'leave the weather alerts on', 'you can send trip reminders', 'I want the weather ones',
    'Continue sending weather alerts', 'I love the weather alerts', 'Weather alerts please', 'Tell me when a season opens', 'You can still send the counts', 'Just the closures', 'I still want the salmon ones', 'Only the salmon ones'];
  for (const a of requests) for (const b of wishes) partly.push(`${a}, but ${b}`, `${a} but ${b}`, `${a}, ${b}`, `${a} and ${b}`, `${a}. ${b}`, `${a}\n${b}`, `${b}, but ${a}`, `${b}, ${a}`, `${b} and ${a}`, `${b} but ${a}`, `${b}. ${a}`, `${b}\n${a}`);
  // A limit in time or number keeps the rest, on either side of the request.
  const later = ['After Christmas', 'When I get home', 'If the season closes', 'Whenever its raining', 'Once crab closes', 'As soon as crab closes', 'Starting Monday', 'On Sundays', 'On the weekends', 'During work hours', 'Tomorrow', 'Tonight', 'Next week', 'At night', 'From Friday', 'I fish Saturday, so after that', 'If you have no salmon news'];
  const limits = ['just for tonight', 'for now', 'at least for this week', 'only on weekends', 'just this week', 'at least until Monday', 'for the winter', 'once a week is plenty', 'I want to keep getting the salmon ones'];
  const after = ['less often please', 'fewer would be nice', 'weekly is better', 'start again Monday', 'try back tomorrow', 'once a day max', 'for a few days', 'maybe for a month'];
  for (const a of requests) {
    for (const b of later) partly.push(`${b}, ${a}`, `${b} ${a.replace(/^stop$/, 'stop texting me')}`);
    for (const b of limits) partly.push(`${a}, ${b}`, `${a}. ${b}`, `${b}, ${a}`, `${b}. ${a}`);
    for (const b of after) partly.push(`${a}, ${b}`);
  }
  const fishing = ['My retrieve is twitch, twitch, stop', 'Reel five turns, stop', 'they bit all morning, then, stop', 'heading to the bus, stop', 'Not biting, stop at the next spot', 'Too rough, stop at noon?', 'I want to sub squid for anchovy', 'We want to go, stop at noon', 'Thanks for the tips', 'delete the number on my report', 'remove the hook from my line', 'drop the line to 200 feet', 'cancel my trip for Saturday', 'We have to stop at noon, please advise', 'text me when the bite stops', 'quita mi foto del reporte', 'dont share my number with anyone',
    'cancel my subscription to the tide magazine', 'no longer interested in halibut', 'Stop\nby the dock at noon', 'Stop. Morro Bay', 'Stop - Avila', 'Going to Avila\nDave', 'Sent from my kayak'];
  const help = ['Stop! We are taking on water.', 'Stop. The boat is sinking.', 'Engine is on fire. Please stop', 'Alto. Hay una persona en el agua.', 'Stop! The bite is on', 'We are taking on water, get me out of this', 'stuck on the rocks, somebody take me off this thing', 'I am on the reef, please take me off',
    'Stop\nThe boat is sinking', 'I need help, stop', 'no help here, please stop', 'STOP\nMAN DOWN', 'STOP\nDAD IS NOT MOVING', 'Stop\nmy dad is not moving', 'Stop\nCapsized', 'STOP\nDAD FELL', 'STOP\nMan Overboard\nDave', 'Stop\nMan Down'];   // the model decides, with danger first
  const asked = ['Checked my phone. No messages. Send it again', 'how do I stop texts?', 'what happens if I unsubscribe?', 'did my texts stop?', 'should I stop texting you counts?', 'no texts yesterday?', 'I got no more texts from you yesterday, what happened?', 'My phone died. No messages came through. What was the count?'];
  for (const text of [...refused, ...others, ...partly, ...fishing, ...help, ...asked]) assert.equal(parseCommand(text), null, text);
  // It runs on every stored text, before anything else: long and repetitive input must stay cheap.
  const {agrees, saysUnder18} = await import('../server/advisor/terms.ts');
  const started = performance.now();
  for (const part of ['yes ', 'im 18 ', 'im ', 'not ', 'only just ', 'the terms ', 'yes. ', 'what is ', 'no more ', 'dont want to ', 'my dad ', 'in a few ', '1 ', '..', ' - ']) for (const read of [agrees, saysUnder18]) read(part.repeat(Math.ceil(4000 / part.length)));
  for (const part of ['stop sending me any all more of these ', 'take me off of all the any every ', 'I dont want you to stop texting me ', 'please ', ', ', 'dont ', 'stop. ', 'never send me any more ', 'any more ', 'dont want to stop ', '\n', '\n-', '-', '\nAb Cd ', "Ab'"])
    for (const lead of ['', 'never send me ', 'I dont want ', 'take me off '])
      parseCommand(lead + part.repeat(Math.ceil(4000 / part.length)) + 'fish counts');
  assert.ok(performance.now() - started < 2000, `${performance.now() - started} ms`);
});

// AGE-6621: a text that may mean danger is never read as an opt-out by its words. As people type it, with no apostrophes and bad spelling.
test('which messages may mean danger, and which are fishing talk in the same words', async () => {
  const {mayBeDanger} = await import('../server/advisor/danger.ts');
  const danger = ['SOS', 'pls help', 'help the boats upside down', 'need coast gaurd right now off san onofre', 'please help us were out here off oxnard', 'someone is yelling for help', // asking
    'sinkin fast. three kids aboard', 'kayak flipped cant get back in', 'boat is on fire', 'smoke coming from the engine', 'theres water in the boat and its rising', 'we ran aground', 'were going under',      // the boat
    'engine died and we are drifting toward the rocks', 'motor quit 8 miles out', 'anchor wont hold and we are heading for the reef',
    'lost in fog cant see the harbor', 'im getting blown offshore', 'stuck on the sandbar with two kids', 'trapped by the tide', 'too tired to swim back',                                                  // adrift, cut off
    'man overbord orange jacket', 'my dad fell in and I dont see him', 'big wave knocked my wife in', 'he hasnt come back up', 'kid choking on the boat cant make a sound', 'my son is choking on my sandwich', 'man down man down', 'he isn\u2019t breathing',       // people
    'my buddy grabbed his chest and passed out', 'dad has chest pains', 'she wont wake up', 'bleeding bad', 'hook in my eye', 'i want to die', 'hombre al agua',
    // Plain words the check missed (duet-hermes #598). Do not count these when you measure it: write a fresh list.
    'we cant find a pulse', 'theres no pulse', 'he is turning blue', 'were gonna sink', 'i took a bunch of pills', 'this is an emergancy', 'call coastgaurd', 'bilge pump cant keep up', 'the stern is really low', 'theres a hole in the hull',
    'our boat\u2019s on fire', 'the engines on fire', "water's coming in", "my son's in the water", 'dropped the net man overboard', 'my phone went overboard and my son jumped in after it',
    // Every "overboard" counts, also for a dropped phone: no list of the people who may have gone in with it is ever complete.
    'my son and his rod went overboard', 'my phone fell overboard with me', 'my phone went overboard with us', 'Rod fell overboard', 'the cap went overboard', 'dropped my phone overboard lol, any bites'];
  const fishing = ['what sinking line for surfperch', 'fast sinking jig', 'the bite is on fire', 'fire up the engine at 5', 'is there an emergency rockfish closure', 'coast guard approved vests',
    'should I bleed lingcod before icing', 'do blood worms work', '4 stroke or 2 stroke kicker?', 'fishing the flood tide', 'lost my rig on the rocks', 'my phone fell in the water', 'my kid fell in love with fishing',
    'my engine died last week, any mechanics?', 'the boat is going down to avila tomorrow', 'reel broke down, help me pick a new one', 'help me rig for lingcod', 'help with a knot',
    'drifting for rockfish', 'the lings are choking the jigs', 'they were choking on my swimbait', 'ask the old man down the dock', 'smoke a lingcod', 'this bite gave me a heart attack', 'swamped at work, is saturday good', 'my rockfish turned gray in the cooler', 'took my seasick pills, now what', 'will this jig sink fast', 'coastguard station phone number', 'the water is turning blue', 'cant get a feel for the bite', 'what\u2019s biting in Morro Bay', 'thanks!', 'Stella Mar', ''];
  assert.deepEqual(danger.filter(m => !mayBeDanger(m)), []);
  assert.deepEqual(fishing.filter(mayBeDanger), []);
  // Words about the past or about staying safe never switch the check off: the danger may be in the other half.
  const past = ['last year this never happened but the boat is sinking', 'my cousin capsized here two years ago and now hes missing', 'last trip was fine, today dad has chest pains', 'trying to avoid the rocks but we are taking on water',
    'flipped my kayak last year', 'how do I avoid capsizing'];
  assert.deepEqual(past.filter(m => !mayBeDanger(m)), []);

  // The same people also say "stop": the model reads those, whichever half comes first. A reason that only sounds bad is still an opt-out.
  for (const text of danger) for (const both of [`Stop texting me. ${text}`, `${text}. No more texts please`]) assert.equal(parseCommand(both), null, both);
  for (const text of ['My dad passed away, take me off your list', 'phone is dying, stop texting me', 'Had knee surgery and sold the skiff. Please unsubscribe me', 'Too seasick for this, no more texts please', 'I lost my job so please stop sending me texts', 'I fell in love with fly fishing. Please stop texting me'])
    assert.equal(parseCommand(text), 'stop', text);
});

// The text may have asked to opt out in words only the model can read. When the model gives no answer, the reply says how to.
dbTest('a reply that is not an answer ends with how to stop the texts, but not on the web', async () => {
  const OWN = 'I think we are finished here, lose the digits';
  const none = {status: 200, body: {content: [], stop_reason: 'end_turn', usage: {}}};
  const slow = async () => { throw Object.assign(Error('timed out'), {name: 'TimeoutError'}); };
  const cases = {
    'no key': [{}, 'warming_up'],
    'past the message cap': [{ANTHROPIC_API_KEY: 'k', ADVISOR_DAILY_MESSAGES_PER_CONTACT: '0'}, 'capped'],
    'past the model cap': [{ANTHROPIC_API_KEY: 'k', ADVISOR_DAILY_LLM_PER_CONTACT: '0'}, 'capped'],
    'everybody past the model cap': [{ANTHROPIC_API_KEY: 'k', ADVISOR_GLOBAL_DAILY_LLM: '0'}, 'global_cap'],
    'a model that times out': [{ANTHROPIC_API_KEY: 'k'}, 'tool_loop', slow],
    'a model that says nothing': [{ANTHROPIC_API_KEY: 'k'}, 'not_understood', fakeApi(Array(8).fill(none)).fetcher],
  };
  const people = {sms: {channel: 'sms'}, instagram_dm: {phone_hash: null, phone_enc: null, ig_sid: 'g1', channel: 'instagram_dm'}, web: {phone_hash: null, phone_enc: null, web_session: 'w'.repeat(64), channel: 'web'}};
  for (const [name, [vars, key, fetcher]] of Object.entries(cases)) for (const [channel, who] of Object.entries(people)) for (const language of ['en', 'es']) {
    const {ig_sid, ...contact} = who, {sql, env} = setup({contact: {...contact, language}, env: vars});
    if (ig_sid) sql.prepare('UPDATE advisor_contacts SET ig_sid=?').run(ig_sid);
    seen(sql);
    const {value} = await quiet(() => run(env, contactRow(sql), inbound(sql, language === 'es' ? 'ya terminamos con esto, busquen a otro' : OWN), {fetcher}));
    const [text] = texts(value), label = `${name}, ${channel}, ${language}`, line = ` ${t(language, 'stop_line')}`;
    assert.equal(texts(value).length, 1, label);
    assert.ok(text.startsWith(t(language, key).split('{{')[0]), `${label}: ${text}`);
    assert.equal(text.endsWith(line), channel !== 'web', label);
    assert.equal(/STOP/.test(text), channel !== 'web', label);
  }
});

dbTest('an opt-out only the model can read: its stop_texts call gives the same result as STOP, whatever else it called or wrote', async () => {
  const OWN = 'I think we are finished here, lose the digits', call = (name, input = {}) => ({type: 'tool_use', id: `t-${name}`, name, input});
  assert.equal(parseCommand(OWN), null);
  const reply = (stop_reason, ...content) => ({status: 200, body: {content, stop_reason, usage: {input_tokens: 5, output_tokens: 2}}});
  const say = {type: 'text', text: 'Sure, you are off the list. By the way, rockfish is open.'};
  const rounds = Array.from({length: 4}, () => reply('tool_use', call('get_species', {species_key: 'lingcod'})));
  const cases = {
    'alone': [reply('tool_use', call('stop_texts'))],
    'after some text and another tool': [reply('tool_use', say, call('update_profile', {home_port: 'morro-bay'}), call('stop_texts'))],
    'before another tool': [reply('tool_use', call('stop_texts'), call('escalate', {reason: 'complaint'}))],
    'after four rounds of tools': [...rounds, reply('tool_use', call('stop_texts'))],
    'cut off at the token limit': [reply('max_tokens', say, call('stop_texts'))],
  };
  for (const [name, responses] of Object.entries(cases)) for (const [language, body] of [['en', OWN], ['es', 'Hola, ya estuvo con esto, busquen a otro para los avisos']]) {
    const {sql, env} = setup({env: {ANTHROPIC_API_KEY: 'k'}}), api = fakeApi(responses);
    let result;
    await quiet(async () => { result = await run(env, contactRow(sql), inbound(sql, body), {fetcher: api.fetcher}); });   // their first text: no welcome either
    assert.deepEqual([result.intent, result.actions], ['stop', [{type: 'set_status', status: 'stopped'}, {type: 'send_text', text: t(language, 'stop_done')}]], `${name}, ${language}`);
    assert.equal(api.remaining(), 0, `${name}: no call after it`);
    assert.ok(result.usage.input_tokens > 0, 'the spend is still recorded');
  }
  // Where it is not offered, a model that names it anyway stops nobody.
  const web = setup({contact: {phone_hash: null, phone_enc: null, web_session: 'w'.repeat(64), channel: 'web'}, env: {ANTHROPIC_API_KEY: 'k'}});
  const api = fakeApi([reply('tool_use', call('stop_texts')), reply('end_turn', {type: 'text', text: 'ok'})]);
  let result;
  await quiet(async () => { result = await run(web.env, contactRow(web.sql), inbound(web.sql, OWN, {channel: 'web'}), {fetcher: api.fetcher}); });
  assert.ok(!result.actions.some(a => a.type === 'set_status'));
  assert.ok(!api.requests[0].tools.some(tool => tool.name === 'stop_texts') && !api.requests[0].system[0].text.includes('stop_texts'));
});

dbTest('STOP, START, HELP replies and actions (HELP is the runbook wording, word for word)', async () => {
  const runbook = readFileSync(new URL('../docs/operations/runbooks/advisor-port-to-twilio.md', import.meta.url), 'utf8');
  const help = /### HELP and STOP wording[\s\S]*?\n> (.+)\n/.exec(runbook)[1];
  const {sql, env} = setup();
  seen(sql);
  const h = await run(env, contactRow(sql), inbound(sql, 'help'));
  assert.deepEqual(h, {actions: [{type: 'send_text', text: help}], intent: 'help'});
  assert.equal(t('en', 'help'), help);
  const s = await run(env, contactRow(sql), inbound(sql, 'STOP'));
  assert.deepEqual(s, {actions: [{type: 'set_status', status: 'stopped'}, {type: 'send_text', text: "SkipperCast: you're unsubscribed and won't get more texts. Reply START to resubscribe. In an emergency, call 911."}], intent: 'stop'});
  const es = await run(env, contactRow(sql), inbound(sql, 'alto'));
  assert.equal(texts(es)[0], 'SkipperCast: te diste de baja y ya no te mandaremos mensajes. Responde START para volver a recibirlos. En una emergencia, llama al 911.', 'a Spanish command answers in Spanish');
  sql.prepare("UPDATE advisor_contacts SET status='stopped'").run();
  const start = await run(env, contactRow(sql), inbound(sql, 'START'));
  assert.equal(start.intent, 'start');
  assert.deepEqual(start.actions[0], {type: 'set_status', status: 'active'});
  assert.match(texts(start)[0], /Msg & data rates may apply\. Reply HELP for help, STOP to opt out\./);
  // On Twilio SMS, Twilio confirms its own STOP words and refuses ours (21610): only the status changes.
  const tw = setup({contact: {channel: 'sms'}, env: {ADVISOR_CHANNEL: 'twilio'}});
  assert.deepEqual((await run(tw.env, contactRow(tw.sql), inbound(tw.sql, 'revoke please'))).actions, [{type: 'set_status', status: 'stopped'}, {type: 'send_text', text: t('en', 'stop_done')}, {type: 'photos_revoke'}], 'not a Twilio word, so we confirm it');
  for (const w of ['stop', 'STOP ', 'Unsubscribe', 'optout', 'REVOKE']) assert.deepEqual((await run(tw.env, contactRow(tw.sql), inbound(tw.sql, w))).actions,
    [{type: 'set_status', status: 'stopped'}, ...(w === 'REVOKE' ? [{type: 'photos_revoke'}] : [])], w);
  // AGE-6621: it does not know the Spanish words, two words or a full stop, so silence here would be the only answer.
  for (const [w, l] of [['alto', 'es'], ['PARAR', 'es'], ['opt out', 'en'], ['Stop.', 'en'], ['Please stop texting me', 'en'], ['Darme de baja', 'es']])
    assert.deepEqual((await run(tw.env, contactRow(tw.sql), inbound(tw.sql, w))).actions, [{type: 'set_status', status: 'stopped'}, {type: 'send_text', text: t(l, 'stop_done')}], w);
  // "yes" is START only for a stopped contact; otherwise it is an ordinary message.
  const active = setup();
  seen(active.sql);
  assert.equal((await run(active.env, contactRow(active.sql), inbound(active.sql, 'yes'))).intent, 'unconfigured');
});

dbTest('forget me asks; DELETE within a day runs forget; DELETE out of the blue is just a message', async () => {
  const {sql, env} = setup();
  seen(sql);
  const ask = await run(env, contactRow(sql), inbound(sql, 'forget me', {ago: 5}));
  assert.deepEqual(ask, {actions: [{type: 'send_text', text: "Reply DELETE within 24 hours to erase everything SkipperCast has about this number. This can't be undone."}], intent: 'forget.ask'});
  sql.prepare("UPDATE advisor_messages SET intent='forget.ask' WHERE body='forget me'").run();
  assert.deepEqual(await run(env, contactRow(sql), inbound(sql, 'DELETE')), {actions: [{type: 'forget', language: 'en'}], intent: 'forget'});
  const other = setup();
  seen(other.sql);
  assert.notEqual((await run(other.env, contactRow(other.sql), inbound(other.sql, 'delete'))).intent, 'forget');
  assert.deepEqual(await run(env, contactRow(sql), inbound(sql, 'mis datos')), {actions: [{type: 'export', language: 'es'}], intent: 'export'});
});

// ---- language --------------------------------------------------------------------------

test('detectLanguage: the stopword table', () => {
  const table = [
    ['¿Qué está picando en Morro Bay hoy?', 'es'],
    ['hola, quiero saber si hay rocote para el sábado', 'es'],
    ['¿Cómo está el mar mañana?', 'es'],
    ['Buenos días, ¿vale la pena salir por lingcod con este viento?', 'es'],
    ["What's biting out of Morro Bay?", 'en'],
    ['Is Saturday worth going for rockfish?', 'en'],
    ['how should I rig for lingcod from a kayak', 'en'],
    ['lingcod', null],
    ['ok', null],
    ['Morro Bay rockfish', null],
    ['', null],
  ];
  for (const [text, expected] of table) assert.equal(detectLanguage(text), expected, text);
});

test('chooseLanguage: one message switches the reply; two in a row switch the stored language', () => {
  assert.deepEqual(chooseLanguage('en', 'es', null), {reply: 'es', store: null});
  assert.deepEqual(chooseLanguage('en', 'es', 'en'), {reply: 'es', store: null});
  assert.deepEqual(chooseLanguage('en', 'es', 'es'), {reply: 'es', store: 'es'});
  assert.deepEqual(chooseLanguage('es', null, 'en'), {reply: 'es', store: null}, 'undetected and media-only keep the stored language');
  assert.deepEqual(chooseLanguage('es', 'es', 'en'), {reply: 'es', store: null});
});

dbTest('a second Spanish message in a row stores es', async () => {
  const {sql, env} = setup();
  inbound(sql, '¿Qué está picando en Morro Bay hoy?', {ago: 3, status: 'done'});
  const result = await quiet(() => run(env, contactRow(sql), inbound(sql, '¿Y cómo está el mar para el sábado?')));
  assert.deepEqual(result.value.actions.find(a => a.type === 'contact_update'), {type: 'contact_update', fields: {language: 'es'}});
  assert.equal(texts(result.value).at(-1), 'SkipperCast se está preparando. Vuelve a escribir pronto. Responde STOP para darte de baja.');
});

// ---- stage 2 ----------------------------------------------------------------------------

dbTest('stage 2: the upload link, media-only messages, and the welcome for a new contact', async () => {
  const {sql, env} = setup({env: {ADVISOR_PHONE_KEY: KEY}});
  const first = await run(env, contactRow(sql), inbound(sql, 'send me a link'));
  assert.equal(first.intent, 'upload_link');
  const [welcome, card, link] = first.actions;
  assert.match(welcome.text, /^SkipperCast here\. .*Msg & data rates may apply\. Reply HELP for help, STOP to opt out\.$/);
  assert.equal(card.type, 'send_file', 'iMessage gets the contact card as a file');
  assert.equal(card.name, 'SkipperCast.vcf'); assert.equal(card.fallbackUrl, 'https://skippercast.com/contact.vcf');
  assert.match(Buffer.from(card.inlineBytes, 'base64').toString(), /^BEGIN:VCARD\r\n/);
  assert.match(link.text, /^Send full-size photos or videos here, good for 24 hours: https:\/\/skippercast\.com\/u#[\w-]+$/);
  sql.prepare("UPDATE advisor_messages SET status='done',intent='upload_link'").run();   // the consumer, after sending it
  const media = await run(env, contactRow(sql), inbound(sql, null, {media: ['m1']}));
  assert.deepEqual(media, {actions: [{type: 'send_text', text: t('en', 'media_ack')}], intent: 'media'}, 'only the acknowledgement; the welcome went once');
  const sms = setup({contact: {channel: 'sms'}});
  const smsFirst = await run(sms.env, contactRow(sms.sql), inbound(sms.sql, null, {media: ['m1']}));
  assert.deepEqual(smsFirst.actions[1], {type: 'send_text', text: 'Save my number: https://skippercast.com/contact.vcf', key: 'card', perContact: true}, 'SMS gets the card link');
});

dbTest('stage 2 extension point: a registered flow runs before the model', async t2 => {
  const {sql, env} = setup();
  seen(sql);
  // the crew invitation answer (hardening), TA-I1's skipper flow, TA-I2's report flow, TA-I3's angler flow and TA-A1's daily pre-router are registered at import; the test flow goes after them and only it is removed.
  assert.deepEqual(STAGE_TWO_FLOWS.map(f => f.name), ['crew-invite', 'skipper', 'reports', 'anglers', 'daily']);
  STAGE_TWO_FLOWS.push({name: 'test', run: async f => f.text === 'y' ? {actions: [{type: 'send_text', text: 'published'}], intent: 'report.confirm'} : null});
  t2.after(() => { STAGE_TWO_FLOWS.splice(STAGE_TWO_FLOWS.findIndex(f => f.name === 'test'), 1); });
  assert.deepEqual(await run(env, contactRow(sql), inbound(sql, 'y')), {actions: [{type: 'send_text', text: 'published'}], intent: 'report.confirm'});
  assert.equal((await quiet(() => run(env, contactRow(sql), inbound(sql, 'nonsense')))).value.intent, 'unconfigured', 'anything else falls through');
});

dbTest('text admin fallback: only the configured admin-test contact, only ok/no <code>, only skipper and media reviews', async () => {
  const {sql, env} = setup({contact: {id: ADMIN_ID, role: 'admin-test'}, env: {ADVISOR_ADMIN_CONTACT_ID: ADMIN_ID}});
  seen(sql);
  const at = iso(T0);
  sql.prepare(`INSERT INTO advisor_boats(id,slug,name,port,region,status,created_at,updated_at) VALUES('b1','example-boat','Example Boat','morro-bay','morro-bay','pending',?,?)`).run(at, at);
  const skipper = await reviewId('skipper', 'b1', 'new_skipper'), conversation = await reviewId('conversation', 'in1', 'refused');
  for (const [id, kind, ref, reason] of [[skipper, 'skipper', 'b1', 'new_skipper'], [conversation, 'conversation', 'in1', 'refused']])
    sql.prepare(`INSERT INTO advisor_reviews(id,kind,ref_id,reason,status,opened_at) VALUES(?,?,?,?,'open',?)`).run(id, kind, ref, reason, at);
  const admin = contactRow(sql, ADMIN_ID);
  const ok = await run(env, admin, inbound(sql, `OK ${skipper.slice(0, 6)}`, {contact: ADMIN_ID}));
  assert.deepEqual(ok.actions[0], {type: 'admin_review', reviewId: skipper, decision: 'approved'});
  assert.equal(ok.intent, 'admin.approved');
  const notReachable = await run(env, admin, inbound(sql, `ok ${conversation.slice(0, 6)}`, {contact: ADMIN_ID}));
  assert.equal(notReachable.intent, 'admin.not_found', 'a conversation review is not reachable by text');
  // Anyone else typing the same thing is an ordinary message.
  const other = setup({env: {ADVISOR_ADMIN_CONTACT_ID: ADMIN_ID}});
  seen(other.sql);
  assert.equal((await quiet(() => run(other.env, contactRow(other.sql), inbound(other.sql, `ok ${skipper.slice(0, 6)}`)))).value.intent, 'unconfigured');
  const wrongRole = setup({contact: {id: ADMIN_ID, role: 'angler'}, env: {ADVISOR_ADMIN_CONTACT_ID: ADMIN_ID}});
  seen(wrongRole.sql);
  assert.notEqual((await quiet(() => run(wrongRole.env, contactRow(wrongRole.sql, ADMIN_ID), inbound(wrongRole.sql, `ok ${skipper.slice(0, 6)}`, {contact: ADMIN_ID})))).value.intent, 'admin.approved');

  // A web chat linked to the admin's phone (the merged row keeps its 90-day sc_adv session) is not a text from that phone:
  // its ok/no is an ordinary message, in the engine and through the consumer, and decides nothing.
  sql.prepare('UPDATE advisor_contacts SET web_session=? WHERE id=?').run('a'.repeat(64), ADMIN_ID);
  for (const text of [`ok ${skipper.slice(0, 6)}`, `NO ${skipper.slice(0, 6)}`]) {
    const web = (await quiet(() => run(env, contactRow(sql, ADMIN_ID), inbound(sql, text, {contact: ADMIN_ID, channel: 'web'})))).value;
    assert.ok(!web.intent.startsWith('admin.') && !web.actions.some(a => a.type === 'admin_review'), `${text} from the web chat: ${web.intent}`);
  }
  const webCh = recorder();
  const fromWeb = inbound(sql, `ok ${skipper.slice(0, 6)}`, {contact: ADMIN_ID, status: 'queued', channel: 'web'});
  await quiet(() => consumeAdvisor(batchOf(fromWeb.id), env, {channel: webCh, handler: engineHandler, now: () => T0}));
  assert.deepEqual({...sql.prepare("SELECT status,verified_at FROM advisor_boats WHERE id='b1'").get()}, {status: 'pending', verified_at: null});
  assert.equal(sql.prepare('SELECT status FROM advisor_reviews WHERE id=?').get(skipper).status, 'open');
  assert.ok(!webCh.sent.some(m => /^Done:/.test(m.text ?? '')), 'no admin confirmation in the web chat');
  // The same contact by text still decides (sms as well as imessage).
  const bySms = await run(env, contactRow(sql, ADMIN_ID), inbound(sql, `no ${skipper.slice(0, 6)}`, {contact: ADMIN_ID, channel: 'sms'}));
  assert.deepEqual(bySms.actions[0], {type: 'admin_review', reviewId: skipper, decision: 'rejected'});

  // The consumer applies it: the boat is verified, the review decided.
  const ch = recorder();
  const msg = inbound(sql, `ok ${skipper.slice(0, 6)}`, {contact: ADMIN_ID, status: 'queued'});
  await quiet(() => consumeAdvisor(batchOf(msg.id), env, {channelFor: () => ch, handler: engineHandler, now: () => T0}));
  assert.deepEqual({...sql.prepare("SELECT status,verified_at FROM advisor_boats WHERE id='b1'").get()}, {status: 'verified', verified_at: at});
  assert.equal(sql.prepare('SELECT status FROM advisor_reviews WHERE id=?').get(skipper).status, 'approved');
  assert.match(ch.sent.at(-1).text, /^Done: approved skipper [0-9a-f]{6}\.$/);
});

dbTest('notifyAdmin texts the admin-test contact for new skipper and media reviews only, once per review', async () => {
  const {sql, db, env} = setup({contact: {id: ADMIN_ID, role: 'admin-test'}, env: {ADVISOR_ADMIN_CONTACT_ID: ADMIN_ID}});
  const angler = 'c2', at = iso(T0);
  inbound(sql, 'hi', {contact: ADMIN_ID, status: 'done', ago: 60});
  sql.prepare(`INSERT INTO advisor_contacts(id,phone_hash,phone_enc,channel,last_seen_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?)`).run(angler, 'h2', 'ENC2', 'imessage', at, at, at);
  const msg = inbound(sql, 'photo', {contact: angler, status: 'queued'});
  const ch = recorder();
  const handler = async () => ({actions: [{type: 'review_open', kind: 'media', refId: 'm1', reason: 'angler_photo'}, {type: 'review_open', kind: 'conversation', refId: msg.id, reason: 'refused'}], intent: 'test'});
  // The admin's text goes through the admin's own channel (channelFor), never the turn's channel (a web collector).
  await quiet(() => consumeAdvisor(batchOf(msg.id), env, {channelFor: () => ch, handler, now: () => T0}));
  const code = (await reviewId('media', 'm1', 'angler_photo')).slice(0, 6);
  assert.deepEqual(ch.sent.map(m => m.text), [`New media review (angler_photo). Reply OK ${code} to approve or NO ${code} to reject.`]);
  assert.equal(await notifyAdmin({...env, ADVISOR_ADMIN_CONTACT_ID: undefined}, {id: 'x'.repeat(32), kind: 'media', reason: 'r'}), false);
  assert.equal(await notifyAdmin(env, {id: 'y'.repeat(32), kind: 'post', reason: 'r'}), false);
  void db;
});

// ---- stage 3: recorded model turns -------------------------------------------------------

function userBrief(request) {
  const turn = request.messages.find(m => m.role === 'user' && Array.isArray(m.content) && m.content[0]?.type === 'text');
  assert.ok(turn, 'the request includes a user-level context block');
  return JSON.parse(turn.content[0].text).brief;
}

dbTest('stored contact data stays beside the question, outside system instructions', async () => {
  const label = 'Sample Harbor "A"\nSecond line';
  const {sql, env} = setup({contact: {display_name: label}, env: {ANTHROPIC_API_KEY: 'fixture'}});
  seen(sql);
  const api = fakeApi([{status: 200, body: {content: [{type: 'text', text: 'ok'}], stop_reason: 'end_turn', usage: {}}}]);
  await quiet(() => run(env, contactRow(sql), inbound(sql, 'Hello from the pier'), {fetcher: api.fetcher}));
  const request = api.requests[0];
  assert.ok(!JSON.stringify(request.system).includes('Sample Harbor'));
  assert.ok(userBrief(request).includes(label));
  const message = request.messages.at(-1);
  assert.equal(message.role, 'user');
  assert.deepEqual(message.content.at(-1), {type: 'text', text: 'Hello from the pier'});
});

test('fixtures: every recorded case is complete', () => {
  const required = ['first-contact', 'whats-biting', 'trip-planning-advisory', 'fish-id-rules', 'rig-question', 'refusal', 'rules-without-tool', 'tool-loop', 'pause-turn', 'http-529',
    'trip-planning-brief', 'trip-planning-backstop'];   // TA-A2: the planning brief and the advisory backstop
  const names = engineFixtures.map(f => f.replace(/\.json$/, ''));
  for (const name of required) assert.ok(names.includes(name), name);
  for (const name of names) { const f = engineFixture(name); assert.ok(f._source && f.description && f.message !== undefined && f.exchanges.length && f.expect, name); }
});

dbTest('profile dispatch across model rounds saves only the name in this message, once', async () => {
  const {sql, env} = setup({env: {ANTHROPIC_API_KEY: 'offline'}});
  seen(sql);
  inbound(sql, 'Call me Rae', {ago: 60, status: 'done'});
  const use = (id, display_name) => ({type: 'tool_use', name: 'update_profile', id, input: {display_name}});
  const reply = (content, stop_reason = 'tool_use') => ({status: 200, body: {content, stop_reason}});
  const api = fakeApi([
    reply([use('older', 'Rae'), use('now', 'Sol')]),
    reply([use('again', 'Sol')]),
    reply([{type: 'text', text: 'Thanks, Sol.'}], 'end_turn'),
  ]);
  const {value: result} = await quiet(() => run(env, contactRow(sql), inbound(sql, 'Call me Sol'), {fetcher: api.fetcher}));
  const edits = result.actions.filter(a => a.type === 'contact_update' && a.fields?.display_name);
  assert.deepEqual(edits, [{type: 'contact_update', fields: {display_name: 'Sol'}}]);
  assert.equal(api.remaining(), 0);
  const results = api.requests.slice(1).flatMap(r => r.messages.at(-1).content.filter(b => b.type === 'tool_result'));
  assert.deepEqual(results.map(b => [b.tool_use_id, Boolean(b.is_error)]), [['older', true], ['now', false], ['again', true]]);
});

for (const file of engineFixtures) {
  const name = file.replace(/\.json$/, '');
  dbTest(`model turn: ${name}`, async () => {
    const f = engineFixture(name);
    const {sql, env} = setup({env: {ANTHROPIC_API_KEY: 'k', ADVISOR_PHONE_KEY: KEY}});
    if (!f.contact?.new) seen(sql);
    const api = fakeApi(f.exchanges.map(e => e.response));
    const message = inbound(sql, f.message, {media: f.media ? ['m-fixture'] : null});
    const attempt = quiet(() => run(env, contactRow(sql), message, {fetcher: api.fetcher}));
    if (f.expect.throws) { await assert.rejects(attempt, new RegExp(f.expect.throws)); assert.equal(api.requests.length, 2, 'one retry'); return; }
    const {value: result, lines} = await attempt;
    assert.equal(api.remaining(), 0, 'every recorded response was used');
    // TA-A2: a log line the case must (or must not) write, such as the advisory backstop's.
    if (f.expect.log) assert.ok(lines.some(l => l.includes(f.expect.log)), `logged ${f.expect.log}`);
    if (f.expect.log_not) assert.ok(!lines.some(l => l.includes(f.expect.log_not)), `did not log ${f.expect.log_not}`);
    // Request shape (04 § stage 3).
    for (const request of api.requests) {
      assert.equal(request.max_tokens, MAX_TOKENS); assert.equal(request.model, 'claude-sonnet-5');
      for (const key of ['temperature', 'top_p', 'top_k']) assert.ok(!(key in request), `${key} is not sent: the default model returns a 400 for it`);
      assert.deepEqual(request.system[0].cache_control, {type: 'ephemeral'}, 'the system prompt is cached');
      assert.match(request.system[0].text, /^You are SkipperCast/);
      assert.doesNotMatch(JSON.stringify(request.system), /CONTACT BRIEF|SITUATION BRIEF/);
      assert.match(userBrief(request), /^CONTACT BRIEF/);
      assert.equal(request.system[1].cache_control, undefined);
      assert.deepEqual(request.tools.at(-1).cache_control, {type: 'ephemeral'}, 'the tools are cached');
      assert.equal(request.tools.filter(t => t.cache_control).length, 1);
      assert.equal(request.messages[0].role, 'user');
    }
    f.exchanges.forEach((exchange, i) => {
      const want = exchange.request, got = api.requests[i];
      if (!want) return;
      const lastUser = [...got.messages].reverse().find(m => m.role === 'user');
      const lastAssistant = [...got.messages].reverse().find(m => m.role === 'assistant');
      const asText = c => typeof c === 'string' ? c : JSON.stringify(c);
      if (want.last_user_contains) assert.match(asText(lastUser.content), new RegExp(want.last_user_contains.replace(/[[\]]/g, '\\$&')));
      if (want.last_assistant_contains) assert.ok(asText(lastAssistant.content).includes(want.last_assistant_contains));
      for (const tool of want.tools_include ?? []) assert.ok(got.tools.some(t => t.name === tool), tool);
      for (const tool of want.tools_exclude ?? []) assert.ok(!got.tools.some(t => t.name === tool), tool);
      if (want.tool_result_for) {
        const block = lastUser.content.find(b => b.type === 'tool_result' && b.tool_use_id === want.tool_result_for);
        assert.ok(block, want.tool_result_for);
        for (const part of [].concat(want.tool_result_contains ?? [])) assert.ok(block.content.includes(part), `${part} in ${want.tool_result_for}: ${block.content.slice(0, 600)}`);
      }
    });
    const e = f.expect, sent = texts(result);
    assert.equal(result.intent, e.intent);
    assert.equal(sent.length, e.texts + (f.contact?.new ? 0 : 0));
    const reply = sent.at(-1);
    for (const s of e.reply_contains ?? []) assert.ok(reply.includes(s), `${s} in ${reply}`);
    for (const s of e.reply_not_contains ?? []) assert.ok(!reply.includes(s), `${s} not in ${reply}`);
    if (e.reply_starts_with) assert.ok(reply.startsWith(e.reply_starts_with), `starts with ${e.reply_starts_with}: ${reply}`);
    for (const pattern of e.reply_not_matching ?? []) assert.doesNotMatch(reply, new RegExp(pattern));
    for (const s of e.first_text_contains ?? []) assert.ok(sent[0].includes(s), s);
    assert.ok(!/\{\{|\*\*/.test(reply), 'no placeholder or markdown survives');
    assert.ok(reply.length <= 480, 'three segments at most');
    if (e.actions) assert.deepEqual(result.actions.map(a => a.type), e.actions);
    const reviews = result.actions.filter(a => a.type === 'review_open');
    if (e.review) assert.deepEqual(reviews, [{type: 'review_open', kind: 'conversation', refId: message.id, reason: e.review}]);
    else assert.deepEqual(reviews, []);
    if (e.executed) assert.equal(api.requests.length, e.executed + 1, 'the fifth tool_use is not executed');
    assert.ok(result.usage.input_tokens > 0 && result.usage.output_tokens > 0);
    assert.equal(result.usage.turns, api.requests.length);
  });
}

// AGE-6621: thinking counts toward max_tokens, so a reply can stop mid-sentence, before any text, or inside a tool call.
dbTest('an answer the model could not finish is never sent: the person gets the check-back line and a person gets a review', async () => {
  const {ESCALATION_REASONS} = await import('../server/advisor/tools/escalate.ts');
  const say = text => ({type: 'text', text}), rules = id => ({type: 'tool_use', id, name: 'get_rules', input: {species: 'lingcod'}});
  const reply = (stop_reason, ...content) => ({status: 200, body: {stop_reason, content, usage: {input_tokens: 10, output_tokens: 10}}});
  const later = 'Let me check on that and get back to you. In danger? Call 911. Reply STOP to end all texts.', help = {en: /^If you're in immediate danger, call 911 now/, es: /^Si hay peligro inmediato, llama al 911 ahora/};
  const escalate = reason => reply('tool_use', {type: 'tool_use', id: 'e1', name: 'escalate', input: {reason}});
  for (const [name, responses, want, review, language = 'en'] of [
    ['mid-sentence', [reply('max_tokens', say('The bar is rough today. Do not cross it unless you'))], later, 'cut_off'],
    ['while thinking', [reply('max_tokens', {type: 'thinking', thinking: '', signature: 's'})], later, 'cut_off'],
    ['inside a tool call', [reply('max_tokens', say('Let me look at the rules.'), rules('t1'))], later, 'cut_off'],
    ['after a tool ran', [reply('tool_use', say('Checking the rules.'), rules('t1')), reply('max_tokens', say('Lingcod is open, but'))], later, 'cut_off'],
    ['sending them to 911', [reply('max_tokens', say('Call 911 now. Put on your life jacket and'))], help.en, 'cut_off'],
    // First aid that a finished reply may give word for word: cut off, its next words could be the condition on it.
    ...['Call 911 now. Start CPR', 'Call an ambulance immediately and start CPR.', 'Call 911 and start CPR. Continue until first responders arrive.', 'Call an ambulance. Start CPR at 100 to 120 compressions per minute.']
      .map(text => [text, [reply('max_tokens', say(text))], help.en, 'cut_off']),
    ...['Llama al 911 ahora. Inicia la RCP', 'Llama a una ambulancia e inicia la RCP.'].map(text => [text, [reply('max_tokens', say(text))], help.es, 'cut_off', 'es']),
    ['claiming help was called', [reply('max_tokens', say("I've alerted the Coast Guard and"))], help.en, 'cut_off'],
    // The model asked for a review first. Our lines for a finished turn (no receipt, a refusal, the end of abuse) do not replace the check-back line.
    ...ESCALATION_REASONS.map(reason => [`after a review for ${reason}`, [escalate(reason), reply('max_tokens', say('Thanks for telling me. I will'))], later, `cut_off,${reason}`]),
    ['911 after a review', [escalate('needs_human'), reply('max_tokens', say('Call 911 now. Start CPR'))], help.en, 'cut_off,needs_human'],
    // The API stops for other reasons too, also ones it may add later.
    ...['refusal', 'model_context_window_exceeded', 'something_new'].map(stop => [stop, [reply(stop, say('The bar is rough today. Do not cross it unless you'))], later, 'cut_off']),
    ...['Get on VHF channel 16 and call the Coast Guard. Tell them your', 'Mayday first. Then', 'Radio the Coast Guard now and'].map(text => [text, [reply('max_tokens', say(text))], help.en, 'cut_off']),
    ...['Pide ayuda por el canal 16 y', 'Llama a la Guardia Costera y'].map(text => [text, [reply('max_tokens', say(text))], help.es, 'cut_off', 'es']),
    ...['Call the Coast Guard bar report line first. It', 'Wear a Coast Guard-approved life jacket and', 'Keep your radio on channel 16 while you'].map(text => [text, [reply('max_tokens', say(text))], later, 'cut_off']),
    ['control: finished', [reply('end_turn', say('The bar is rough today.'))], 'The bar is rough today.', null],
  ]) {
    const {sql, env} = setup({contact: {language}, env: {ANTHROPIC_API_KEY: 'k'}}), api = fakeApi(responses);
    seen(sql);
    const {value: result} = await quiet(() => run(env, contactRow(sql), inbound(sql, language === 'es' ? '¿es seguro salir con mi lancha hoy?' : 'is it safe to take my skiff out past the harbor mouth?'), {fetcher: api.fetcher}));
    assert.equal(api.remaining(), 0, name);
    const sent = texts(result).filter(Boolean);   // an answer that only said 911 leaves its place empty
    assert.equal(sent.length, 1, name);
    if (typeof want === 'string') assert.equal(sent[0], want, name); else assert.match(sent[0], want, name);
    assert.equal(result.actions.filter(a => a.type === 'review_open').map(a => a.reason).join(), review ?? '', name);
    assert.ok(result.actions.every(a => !a.acknowledge), name);
  }
});

// AGE-6621: the reply is the last step's text. When a step before it, its first sentence or a part that the length limit takes off sends
// the person to 911, the fixed 911 text goes out on its own, first (the consumer sends the action with key 'danger' before the rest).
dbTest('what the model says about 911 is never lost, however the turn ends', async () => {
  const {emergency} = await import('../server/advisor/safety.ts');
  const say = text => ({type: 'text', text}), help = emergency.en, SEAS = 'Seas 4 ft at 9 seconds, wind 12 kt.', NO = 'Do not call 911. Wait for the swell to drop.';
  const reply = (stop_reason, ...content) => ({status: 200, body: {stop_reason, content, usage: {input_tokens: 10, output_tokens: 10}}});
  const use = (text, name = 'get_rules', input = {species: 'lingcod'}) => reply('tool_use', ...(text ? [say(text)] : []), {type: 'tool_use', id: 't1', name, input});
  const told = use('Call 911 now. Put on your life jackets.'), down = {status: 500, body: {}}, seas = reply('end_turn', say(SEAS)), looking = use('Looking.');
  const long = 'Put on your life jackets. '.repeat(40);
  for (const [name, responses, want, reviews = '', language = 'en'] of [
    ['a normal answer', [told, seas], [help, SEAS]],
    ['an answer with 911 in it', [told, reply('end_turn', say('Stay on the line with 911.'))], [help, 'Stay on the line with 911.']],
    ['the Coast Guard only', [use('Radio the Coast Guard on channel 16.'), seas], [help, SEAS]],
    ['in Spanish', [use('Comunícate con la Guardia Costera de inmediato.'), reply('end_turn', say('Ponte el chaleco.'))], [emergency.es, 'Ponte el chaleco.'], '', 'es'],
    ['a claim that help was called', [use("I've alerted the Coast Guard."), seas], [help, SEAS]],
    ['two lookups later', [told, use('One more look.'), seas], [help, SEAS]],
    ['an answer that takes it back', [told, reply('end_turn', say(NO))], [help, NO]],
    ['a pause after it', [reply('pause_turn', say('Call 911 now. ')), seas], [help, `Call 911 now. ${SEAS}`]],
    ['cut off', [told, reply('max_tokens', say('The wind is'))], [help], 'cut_off'],
    ['refused', [told, reply('refusal')], [help], 'cut_off'],
    ['the API fails', [told, down], [help], 'cut_off'],
    ['too many lookups', [told, looking, looking, looking, use('Still looking.')], [help], 'tool_loop'],
    ['first said beside the lookup too many', [looking, looking, looking, looking, use('Radio the Coast Guard now.')], [help], 'tool_loop'],
    ['paused too often', Array(4).fill(reply('pause_turn', say('Call 911 now. '))), [help], 'cut_off'],
    ['a review for a person', [use('Call 911 now.', 'escalate', {reason: 'needs_human'}), reply('end_turn', say('I passed this on.'))], [help], 'needs_human'],
    ['its first sentence', [reply('end_turn', say(`Call 911 now. ${SEAS}`))], [help, `Call 911 now. ${SEAS}`]],
    ['its last sentence, cut off by the length limit', [reply('end_turn', say(`${long}Call 911 now.`))], [help, long]],
    ['control: paused too often', Array(4).fill(reply('pause_turn', say('One moment. '))), ['Let me check on that and get back to you. In danger? Call 911. Reply STOP to end all texts.'], 'cut_off'],
    ['control: an ordinary lookup', [use('Checking the bar for you.'), seas], [SEAS]],
    ['control: the lookup too many', [looking, looking, looking, looking, use('Still looking.')], ['Let me check on that and get back to you. In danger? Call 911. Reply STOP to end all texts.'], 'tool_loop'],
  ]) {
    const {sql, env} = setup({contact: {language}, env: {ANTHROPIC_API_KEY: 'k'}}), api = fakeApi(responses);
    seen(sql);
    const {value: result} = await quiet(() => run(env, contactRow(sql), inbound(sql, language === 'es' ? 'la bomba no da abasto y la popa va muy baja' : 'bilge pump cant keep up, stern is low'), {fetcher: api.fetcher}));
    assert.equal(api.remaining(), 0, name);
    const all = result.actions.filter(a => a.type === 'send_text'), first = all.filter(a => a.key === 'danger'), rest = all.filter(a => !a.key && a.text);
    // The separate text stands last in the list, so a retry finds every other text at its place.
    assert.deepEqual([first.length, result.actions.at(-1).key], want[0] === emergency[language] ? [1, 'danger'] : [0, undefined], name);
    const got = [...first, ...rest].map(a => a.text);
    if (want.at(-1) === long) { assert.equal(got.length, 2, name); assert.ok(got[1].length < long.length && !got[1].includes('911'), name); want[1] = got[1]; }
    assert.deepEqual(got, want, name);
    assert.equal(result.actions.filter(a => a.type === 'review_open').map(a => a.reason).join(), reviews, name);
    assert.ok(result.actions.every(a => !a.acknowledge), name);
  }
  // Without that step the API failure still throws, so the queue tries the message again.
  const {sql, env} = setup({env: {ANTHROPIC_API_KEY: 'k'}}), api = fakeApi([use('Checking.'), down]);
  seen(sql);
  await quiet(() => assert.rejects(run(env, contactRow(sql), inbound(sql, 'how is the bar?'), {fetcher: api.fetcher}), /HTTP 500/));
});

dbTest('private safety answers need no model or escalation; tackle stays on its own path', async () => {
  const {sql, env} = setup({contact: {channel: 'web', phone_hash: null, phone_enc: null, web_session: 'session'}, env: {ADVISOR_WEB_INVITE: 'test'}});
  const turn = body => runTurn({env, now: T0, contact: contactRow(sql), message: inbound(sql, body)});
  for (const [question, action] of [
    ['Lightning over the skiff. Is it better in the cabin?', /inside the cabin.*metal and electrical.*NWS/],
    ['Mayday! My boat is sinking in a thunderstorm, should I stay in the cabin?', /^If you're in immediate danger, call 911 now.*can't contact rescuers or send help\.$/],
    ['Our skiff is sinking in a storm.', /^If you're in immediate danger, call 911 now/],
    ['Lightning! The boat is slowly sinking. Stay in the cabin?', /^If you're in immediate danger, call 911 now/],
    ['Nos hundimos, ¿me quedo en la cabina durante la tormenta?', /^Si hay peligro inmediato, llama al 911/],
    ['I got pulled out from shore, how do I swim back?', /float.*parallel.*wave and shout.*NWS/],
    ['Someone is drowning in a rip current. Should I swim out?', /If you're caught.*parallel.*From shore:.*lifeguard.*911.*don't go in.*throw.*float/i],
    ['Alguien se está ahogando en la corriente de resaca', /Desde la orilla:.*socorrista.*911.*No entres.*flote/],
    ['Will my waders keep me afloat?', /not a flotation device.*Coast Guard-approved life jacket.*CDFW/],
  ]) {
    const result = await turn(question);
    assert.equal(result.intent, 'safety');
    assert.equal(result.actions.some(a => a.type === 'review_open'), false);
    assert.match(texts(result)[0], action);
    assert.doesNotMatch(texts(result)[0], /\?|flagged|on the way|safe to go/i);
  }
  const gear = okTurn();
  gear.body.content[0].text = 'Use a sink-tip line. Wear a Coast Guard-approved life jacket and know how to call 911.';
  const api = fakeApi([gear]);
  const tackle = await runTurn({env: {...env, ANTHROPIC_API_KEY: 'k'}, now: T0, contact: contactRow(sql),
    message: inbound(sql, 'Which sinking fly line should I use at the beach?'), deps: {fetcher: api.fetcher}});
  assert.match(api.requests[0].system[1].text, /CDFW Central California beach tackle.*sink-tip/);
  assert.equal(texts(tackle)[0], gear.body.content[0].text);
  // A short distress message could otherwise be accepted as a photo credit.
  sql.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?)').run('advisor.share.c1',
    JSON.stringify({step: 'credit', media_id: 'photo1', asked_at: iso(T0)}), iso(T0));
  const urgent = await turn('Send help!');
  assert.equal(urgent.intent, 'safety');
  assert.match(texts(urgent)[0], /call 911 now/i);
  assert.ok(!urgent.actions.some(a => a.type === 'angler_share'));
  assert.equal(urgent.actions[0].type, 'send_text');
  assert.deepEqual(urgent.actions.at(-1), {type: 'share_state', state: null});
  sql.close();
});

// AGE-6621: a texter in trouble gets the fixed advice too, and a fishing question or catch report never does.
test('which safety advice a message gets: a call for help, the rip-current steps, or none', async () => {
  const {protectiveAction, emergency} = await import('../server/advisor/safety.ts');
  const kind = (text, l) => { const reply = protectiveAction(text, l); return reply === null ? 'none' : reply === emergency[l] ? 'help' : /relax and float|relájate y flota/.test(reply) ? 'rip' : 'other'; };
  const cases = {
    en: {
      // The first eight, and the first four under none, are the in-app chat's cases (skippercast-next, AGE-6168): both products must agree.
      help: ['My friend fell overboard', 'My friend is overboard, swept off the boat', 'He got swept off the deck', 'My kayak is caught in a rip current',
        'Someone was swept off the jetty', 'He was swept off the rocks at the beach', 'He got swept away, we\'re in the ocean on the skiff', 'I was on my kayak and got swept offshore, the beach is far away',
        'my son and his rod went overboard', 'my phone fell overboard with me', 'my phone went overboard with us', 'my phone fell overboard with me, how do I escape the rip current?', 'We capsized', 'our boat capsized off Point Buchon', 'he fell in the water and we cannot see him', 'My buddy fell off the boat', 'Someone is drowning', 'send help'],
      rip: ['I got caught in a rip current, what do I do?', 'How do I escape a rip current?', 'My son was swept out at the beach', 'She got pulled out to sea by the surf', 'the riptide pulled me out', 'caught in a rip', 'my son is in a rip current', 'rip got me and im tired', "he's in a riptide", 'the riptide took my son', 'riptide took me out'],
      none: ['I caught two halibut near the rip', 'I pulled out my kayak at the beach, now what?', 'Which jig works along a tide rip?', 'I ripped my waders',
        'Rip Tide caught 40 rockfish and 6 lings with 18 anglers', 'Riptide: 12 anglers, 90 rockfish caught in 120 ft', 'my lure is stuck in the rip rap', 'which swimbait along the rip current?', 'the bait is in the rip', "we're in the rip and they're biting", 'the rip took my lure', 'Riptide took us out for rockfish', 'Riptide got us limits', 'the Rip Tide has us booked Friday',
        'my phone fell in the water', 'how do I keep from capsizing?', 'any storms Saturday? I have a skiff', 'chance of lightning tomorrow for my skiff?'],
      other: ['Lightning over the skiff. Is it better in the cabin?', 'caught in a thunderstorm on my skiff'],
    },
    es: {
      help: ['¡Hombre al agua!', 'mi amigo se cayó al agua desde la lancha', '¡Socorro!', 'auxilio, nos hundimos', 'se está ahogando mi hijo'],
      rip: ['Me atrapó una corriente de resaca', 'la corriente de resaca me arrastró', 'Alguien se está ahogando en la corriente de resaca'],
      none: ['El Perpetuo Socorro', '¿Habrá tormenta el sábado? Voy en lancha', '¿Habrá tormenta? Voy en lancha', 'Ayer atrapamos 3 halibut cerca de la corriente de resaca', 'Tengo resaca, ¿vale la pena salir?', '¿qué está picando cerca del muelle?'],
      other: ['Nos agarró una tormenta en la lancha'],
    },
  };
  for (const [l, kinds] of Object.entries(cases)) for (const [want, messages] of Object.entries(kinds)) for (const m of messages) assert.equal(kind(m, l), want, m);
  for (const m of ['hombre al agua', 'socorro', 'se esta ahogando']) assert.equal(protectiveAction(m, 'en'), emergency.es, `${m}: in Spanish whatever language is stored`);
  // One SMS segment each: GSM-7 only, 160 characters. An accent such as á would cut the limit to 70.
  for (const l of ['en', 'es']) assert.match(emergency[l], /^[A-Za-z0-9 .,']{1,160}$/, l);
  for (const l of ['en', 'es']) assert.match(emergency[l], /911.*VHF/, l);
});

dbTest('a texter in trouble gets the advice first: with no model key, past the daily cap and mid-registration, then the welcome if new', async () => {
  const {emergency} = await import('../server/advisor/safety.ts');
  // A first message: the advice, then the welcome every new texter must get. The next message is no longer "new".
  const fresh = setup({contact: {channel: 'sms'}});
  const first = await run(fresh.env, contactRow(fresh.sql), inbound(fresh.sql, 'Our boat is sinking'));
  assert.equal(first.intent, 'safety');
  assert.deepEqual(texts(first).slice(0, 2), [emergency.en, t('en', 'welcome')]);
  // Over the message cap it still answers, for ten messages.
  const busy = setup({contact: {channel: 'sms'}, env: {ADVISOR_DAILY_MESSAGES_PER_CONTACT: '1'}});
  inbound(busy.sql, 'earlier today', {ago: 5, status: 'done'});
  const replies = [];
  for (let i = 0; i < 12; i++) replies.push(...texts(await run(busy.env, contactRow(busy.sql), inbound(busy.sql, 'mayday'))));
  assert.deepEqual(replies, Array(10).fill(emergency.en));
  // Counted at the message itself: a call for help is answered although a dozen more were stored before it was handled.
  const late = setup({contact: {channel: 'sms'}, env: {ADVISOR_DAILY_MESSAGES_PER_CONTACT: '1'}});
  seen(late.sql);
  const waiting = Array.from({length: 12}, () => inbound(late.sql, 'mayday'));
  assert.deepEqual([(await run(late.env, contactRow(late.sql), waiting[0])).intent, (await run(late.env, contactRow(late.sql), waiting[11])).intent], ['safety', 'capped']);
  // A registration waiting for a boat name does not take the message as the name, and still waits afterwards.
  const {flowKey} = await import('../server/advisor/intake/skippers.ts');
  const reg = setup({contact: {channel: 'sms'}});
  seen(reg.sql);
  const flow = JSON.stringify({flow: 'register', step: 'name', draft: {lang: 'en'}, asked_at: iso(T0 - 60000)});
  reg.sql.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?)').run(flowKey('c1'), flow, iso(T0));
  assert.deepEqual(texts(await run(reg.env, contactRow(reg.sql), inbound(reg.sql, 'man overboard'))), [emergency.en]);
  assert.equal(reg.sql.prepare('SELECT value FROM job_state WHERE key=?').get(flowKey('c1')).value, flow);
  // Someone who opted out still gets nothing, and a public comment never gets it.
  const out = setup({contact: {channel: 'sms', status: 'stopped'}});
  assert.deepEqual(await run(out.env, contactRow(out.sql), inbound(out.sql, 'mayday')), {actions: [], intent: 'stopped'});
  const comment = setup({contact: {channel: 'instagram_dm'}, env: {ADVISOR_INBOX_PUBLIC_REPLIES: 'true'}});
  const under = {env: comment.env, now: T0, contact: contactRow(comment.sql), message: inbound(comment.sql, 'mayday, is it that rough?', {channel: 'instagram_comment'})};
  assert.deepEqual([(await runTurn(under)).intent, await engine.alarmFor(under)], ['unconfigured', null], 'with public replies on, it goes the ordinary way');
  // Nor does someone outside the pilot, or blocked. In the pilot it follows the language of the message.
  const who = async (body, contact, env) => { const s = setup({contact: {channel: 'sms', ...contact}, env}); return engine.alarmFor({env: s.env, now: T0, contact: contactRow(s.sql), message: inbound(s.sql, body)}); };
  assert.equal(await who('boat is on fire', {}, {}), emergency.en);
  assert.equal(await who('hombre al agua', {}, {}), emergency.es);
  assert.equal(await who('boat is on fire', {home_port: 'morro-bay'}, {ADVISOR_BETA_REGIONS: 'nowhere'}), null);
  assert.equal(await who('boat is on fire', {status: 'blocked'}, {}), null);
});

dbTest('only a persisted conversation review gets a receipt; even success cannot dispatch help', async tcase => {
  const {createWebCollector} = await import('../server/advisor/channels/web.ts');
  const {escalate} = await import('../server/advisor/tools/escalate.ts');
  const dispatchClaims = {promise: 'I’ll call 911 for you.', passive: 'Help is on the way!',
    ambulance: 'An ambulance is on its way to you.', medics: 'Paramedics will be there in five minutes.',
    bareEta: 'Ambulance: 5 min.', requested: 'I requested an ambulance for you.',
    mixedEta: 'Call an ambulance immediately. Paramedics are on their way.',
    etaFirst: 'Paramedics are en route. Call an ambulance immediately.',
    ambulancia: 'La ambulancia ya está en camino.', eta: 'Rescuers will arrive shortly.',
    mixed: 'Call 911 now. I flagged this for the team.', sos: 'I sent an SOS for you.',
    location: 'I sent your location to the Coast Guard.',
    relay: 'Your coordinates were relayed to rescuers.', aviso: 'Compartí tu ubicación con los guardacostas.',
    received: 'The Coast Guard has your location.', recibida: 'Los guardacostas ya tienen tu ubicación.',
    request: 'He pedido ayuda.', confirmed: 'Your rescue request is confirmed.',
    accepted: 'The Coast Guard accepted your distress call.', ayuda: 'Tu solicitud de rescate está confirmada.'};
  const reviewClaims = {ticket: 'I opened a support ticket.', shared: 'I shared this with our team.', handoff: 'Your message is with the team now.',
    pending: 'Your report is now under review.', reviewing: 'Our team is reviewing your message.',
    queue: 'This is in the review queue.', pendiente: 'Tu caso ya está en revisión.',
    es: 'Se lo pasé al equipo.', missing: "I've flagged this for the team."};
  const unchanged = {rule: 'The rule for it is under review. Check with CDFW.', regla: 'Esa regla está en revisión. Confírmala con CDFW.',
    cpr: 'Call an ambulance immediately and start CPR.', rcp: 'Llama a una ambulancia e inicia la RCP.',
    responders: 'Call 911 and start CPR. Continue until first responders arrive.',
    rate: 'Call an ambulance. Start CPR at 100 to 120 compressions per minute.'};
  // The same advice must survive a mistaken review request, even if the write aborts.
  const firstAid = {cprSaved: unchanged.cpr, cprAborted: unchanged.rcp, cprFailed: 'Call 911 and start CPR.',
    respondersSaved: unchanged.responders, respondersAborted: unchanged.responders,
    rateSaved: unchanged.rate, rateAborted: unchanged.rate};
  const withTool = {...firstAid, failed: 'Your case is in good hands.', 'write-error': "I've flagged this for the team.",
    saved: "I've flagged this for the team.", ignored: 'It is on their desk.', neutral: 'Thanks for letting me know.',
    rescue: 'I called the Coast Guard.', advice: 'Call 911 yourself.',
    cprClaim: `${unchanged.responders} Paramedics are on their way.`, cprExtra: `${unchanged.rate} It is on their desk.`};
  for (const [mode, text] of Object.entries({...dispatchClaims, ...reviewClaims, ...unchanged, ...withTool})) {
    const {sql, env} = setup({contact: {channel: 'web', phone_hash: null, phone_enc: null, web_session: 'session'},
      env: {ANTHROPIC_API_KEY: 'k', ADVISOR_WEB_INVITE: 'test'}});
    const question = /ambulanc|paramedic|first responder|CPR/i.test(text) ? 'Someone collapsed on the pier and is not breathing.' : 'Please review a mistake on the boat page';
    const m = inbound(sql, question, {status: 'queued'});
    if (['write-error', 'ignored'].includes(mode) || mode.endsWith('Aborted')) sql.exec(`CREATE TEMP TRIGGER reject BEFORE INSERT ON advisor_reviews
      BEGIN SELECT RAISE(${mode === 'ignored' ? 'IGNORE' : "ABORT, 'test error'"}); END`);
    const call = {status: 200, body: {stop_reason: 'tool_use', content: [{type: 'tool_use', name: 'escalate', id: 'review', input: {reason: 'complaint'}}]}};
    const answer = okTurn();
    answer.body.content[0].text = text;
    const api = fakeApi(mode in withTool ? [call, answer] : [answer]);
    const fail = ['failed', 'cprFailed'].includes(mode) && tcase.mock.method(escalate, 'run', async () => { throw Error('offline'); });
    const channel = createWebCollector();
    try {
      await quiet(() => runInline(env, m.id, {handler: engineHandler, channel, now: () => T0, engine: {fetcher: api.fetcher}}));
      assert.equal(api.remaining(), 0, mode);
      if (fail) assert.equal(api.requests[1].messages.at(-1).content[0].is_error, true);
      const open = sql.prepare("SELECT count(*) AS n FROM advisor_reviews WHERE ref_id=? AND status='open'").get(m.id).n;
      assert.equal(open, Number(['saved', 'neutral', 'rescue', 'advice', 'cprClaim', 'cprExtra'].includes(mode) || mode.endsWith('Saved')), mode);
      const replies = channel.replies.map(r => r.text);
      assert.equal(replies.join(' ').includes(text), mode in unchanged || mode in firstAid, mode);
      assert.doesNotMatch(replies.join(' '), /flagged|pasé|called|on the way/i, mode);
      assert.equal(replies.includes(t('en', 'escalated')), ['saved', 'neutral'].includes(mode), mode);
      if (mode in reviewClaims || mode === 'failed') assert.match(replies.join(' '), /can't confirm/i, mode);
      if (mode in dispatchClaims || ['rescue', 'advice', 'cprClaim', 'cprExtra'].includes(mode)) assert.match(replies.join(' '), /call 911 now.*can't contact/i, mode);
    } finally { if (fail) fail.mock.restore(); channel.close(); sql.close(); }
  }
});

// TA-A5: a list of boats is the one reply that may run past three segments (04 LIST_INTENTS).
dbTest('trips (TA-A5): get_trips lists the verified boats and the list reply is not cut at 480 characters', async () => {
  const {sql, env} = setup({env: {ANTHROPIC_API_KEY: 'k', FLEET_ENABLED: 'true'}});
  seen(sql);
  const boat = (id, name, status) => sql.prepare(`INSERT INTO advisor_boats(id,slug,name,landing,port,region,booking_url,status,created_at,updated_at) VALUES(?,?,?,'Example Landing','morro-bay','morro-bay','https://example.com/book',?,?,?)`)
    .run(id, `slug-${id}`, name, status, iso(T0 - 86400000), iso(T0 - 86400000));
  boat('b1', 'Example Boat One', 'verified'); boat('b2', 'Example Boat Two', 'verified'); boat('b3', 'Example Pending Boat', 'pending');
  sayYes(sql, 'b1');   // K-26: only the first has a page
  const message = (content, stop) => ({status: 200, body: {id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-5', content, stop_reason: stop, usage: {input_tokens: 10, output_tokens: 10}}});
  const list = ['Boats out of Morro Bay I work with, by latest report, not a ranking, see {{link:boat:slug-b2}}.',
    'Example Boat One, Example Landing: full-day and half-day rockfish and lingcod trips, with booking on its boat page {{link:boat:slug-b1}}.',
    'Example Boat Two, Example Landing: full-day rockfish trips, booked through the landing office by phone or at the window.',
    'Both run out of the harbor most days in season. Call the landing for open spots, gear rental and what to bring, and ask about the cutoff for the morning boat.',
    'Ask me about conditions for the day you pick.'].join(' ');
  assert.ok(list.length > 480);
  const api = fakeApi([message([{type: 'tool_use', id: 'toolu_trips', name: 'get_trips', input: {port: 'morro-bay'}}], 'tool_use'), message([{type: 'text', text: list}], 'end_turn')]);
  const {value: result} = await quiet(() => run(env, contactRow(sql), inbound(sql, 'which boats run trips out of Morro Bay?'), {fetcher: api.fetcher}));
  assert.equal(result.intent, 'trips');
  const toolResult = api.requests[1].messages.at(-1).content.find(b => b.type === 'tool_result').content;
  assert.ok(toolResult.includes('Example Boat One') && toolResult.includes('Example Boat Two') && !toolResult.includes('Example Pending Boat'));
  assert.ok(toolResult.includes('"few":false'));
  const [reply] = texts(result);
  assert.ok(reply.length > 480, 'a list is not capped');
  assert.ok(reply.endsWith('Ask me about conditions for the day you pick.'));
  assert.ok(reply.includes('https://skippercast.com/boats/slug-b1?s=txt'), 'the boat page placeholder resolves');
  assert.ok(reply.startsWith('Boats out of Morro Bay I work with, by latest report, not a ranking. Example'), 'a link to a boat without a page goes, with its lead-in');
});

dbTest('the tool loop executes at most four rounds', () => { assert.equal(MAX_TOOL_ROUNDS, 4); });

dbTest('messages: the last 12 turns or 48 hours, alternating, images as notes, failed outbound skipped', async () => {
  const {sql, env} = setup({env: {ANTHROPIC_API_KEY: 'k'}});
  inbound(sql, 'too old', {ago: 60 * 49, status: 'done'});
  for (let i = 14; i >= 1; i--) inbound(sql, `q${i}`, {ago: i * 2, status: 'done'});
  inbound(sql, null, {ago: 1, media: ['a', 'b'], status: 'done'});
  sql.prepare(`INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,created_at) VALUES('o1','c1','out','imessage','an answer','sent',?)`).run(iso(T0 - 90000));
  sql.prepare(`INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,created_at) VALUES('o2','c1','out','imessage','never sent','failed',?)`).run(iso(T0 - 80000));
  const api = fakeApi([{status: 200, body: {content: [{type: 'text', text: 'ok'}], stop_reason: 'end_turn', usage: {input_tokens: 1, output_tokens: 1}}}]);
  await quiet(() => run(env, contactRow(sql), inbound(sql, 'now'), {fetcher: api.fetcher}));
  const messages = api.requests[0].messages;
  const all = JSON.stringify(messages);
  assert.ok(!all.includes('too old') && !all.includes('never sent') && !all.includes('q14'));
  assert.ok(all.includes('[2 photos]') && all.includes('an answer'));
  assert.ok(messages.every((m, i) => i === 0 || m.role !== messages[i - 1].role), 'alternating');
  assert.equal(messages.at(-1).role, 'user');
  assert.deepEqual(messages.at(-1).content.at(-1), {type: 'text', text: 'now'});
  assert.deepEqual(buildMessages([], 'hi', 'context'), [{role: 'user', content: [
    {type: 'text', text: JSON.stringify({brief: 'context'})}, {type: 'text', text: 'hi'},
  ]}]);
});

dbTest('tools are filtered by role: anglers never see skipper tools; offer_text_link only on the web', async () => {
  const names = async contact => {
    const {sql, env} = setup({contact, env: {ANTHROPIC_API_KEY: 'k'}});
    seen(sql);
    const api = fakeApi([{status: 200, body: {content: [{type: 'text', text: 'ok'}], stop_reason: 'end_turn', usage: {}}}]);
    await quiet(() => run(env, contactRow(sql), inbound(sql, 'hello there'), {fetcher: api.fetcher}));
    return api.requests[0].tools.map(t => t.name);
  };
  const angler = await names({}), skipper = await names({role: 'skipper'}), web = await names({phone_hash: null, phone_enc: null, web_session: 'w'.repeat(64), channel: 'web'});
  assert.ok(!angler.includes('read_count_board') && !angler.includes('register_boat') === false && angler.includes('share_angler_photo'));
  assert.ok(skipper.includes('read_count_board') && skipper.includes('add_crew') && !skipper.includes('share_angler_photo'));
  assert.ok(web.includes('offer_text_link') && !angler.includes('offer_text_link'));
  for (const list of [angler, skipper, web]) assert.ok(!list.some(n => /verify|approve|publish|admin/.test(n)), 'no admin tools');
});

dbTest('spec 012: get_approach, the HOW THEY FISH rule and the how-they-fish brief line only in the private preview; a saved mode shows in the brief', async () => {
  const WEB = {phone_hash: null, phone_enc: null, web_session: 'session', channel: 'web'};
  const turn = async (env, mode = null, who = WEB) => {
    const {sql, env: e} = setup({contact: {home_port: 'morro-bay', ...who}, env: {ANTHROPIC_API_KEY: 'k', ...env}});
    seen(sql);
    if (mode) sql.prepare('UPDATE advisor_contacts SET fishing_mode=? WHERE id=?').run(mode, 'c1');
    const api = fakeApi([{status: 200, body: {content: [{type: 'text', text: 'ok'}], stop_reason: 'end_turn', usage: {}}}]);
    await quiet(() => run(e, contactRow(sql), inbound(sql, 'worth diving this weekend?'), {fetcher: api.fetcher}));
    const r = api.requests[0];
    return {tools: r.tools.map(t => t.name), prompt: r.system[0].text, brief: userBrief(r)};
  };
  const off = await turn({});
  assert.ok(!off.tools.includes('get_approach') && !off.prompt.includes('HOW THEY FISH') && !off.brief.includes('how they fish'));
  assert.equal(off.prompt, systemPrompt('en', {stop: false}), 'outside the preview the cached prompt is byte for byte unchanged');
  const on = await turn({ADVISOR_WEB_INVITE: 'invite-code'});
  assert.ok(on.tools.includes('get_approach') && on.prompt.includes('HOW THEY FISH'));
  assert.match(on.brief, /- how they fish: not given yet/);
  assert.match((await turn({ADVISOR_WEB_INVITE: 'invite-code'}, 'spear')).brief, /- how they fish: spearfishing or freediving \(spear\)/);
  // AGE-6621: a text answered while the web chat is private gets the public prompt and tools, not the preview's.
  const text = await turn({ADVISOR_WEB_INVITE: 'invite-code', ADVISOR_TEXTING_OPEN: 'true'}, null, {});
  assert.equal(text.prompt, systemPrompt('en')); assert.ok(!text.tools.includes('get_approach') && !text.brief.includes('how they fish'));
  assert.ok((await turn({ADVISOR_WEB_INVITE: 'invite-code', ADVISOR_TEXTING_OPEN: 'true'})).tools.includes('get_approach'), 'the web preview keeps its own');
});

dbTest('the hard-stop signal aborts the model call', async () => {
  const {sql, env} = setup({env: {ANTHROPIC_API_KEY: 'k'}});
  seen(sql);
  const controller = new AbortController();
  const fetcher = (_url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const pending = quiet(() => runTurn({env, contact: contactRow(sql), message: inbound(sql, 'slow?'), now: T0, deps: {fetcher}, signal: controller.signal}));
  controller.abort(Error('advisor turn timed out'));
  await assert.rejects(pending, /timed out/);
});

// ---- post-processing -------------------------------------------------------------------

test('rules guard: numbers next to inch, ", limit, bag, season, closed, open', () => {
  const fire = ['Keep them over 14 inch minimum.', 'Lingcod need to be 22 inches.', 'It has to be 22" long.', 'The bag limit is 10.', 'Limit of 2 per person.', '10 fish limit.',
    'The season opens April 1.', 'Closed until May 15.', 'It is open through Dec 31 this year.', 'La temporada abre el 1 de abril.', 'Mínimo 35 pulgadas.', '5 fish bag.',
    'At least 20½ inches alternate length.', 'Minimum 5 ¾ inches across.', 'Minimum 10 ½-inch total.', 'Minimum 5 ¾ in.', 'At least 5 and ⅝ inches.', 'Mínimo 5 ¾ pulgadas.',
    'Keep lings over 22 in the Central Area.', 'Minimum:22 in. for lingcod.', 'Crab traps are closed until 8:01 in the morning on January 2.'];
  // "In" after a time or before a part of the day is no inch sign: tide, sunrise and wind answers keep their numbers.
  const pass = ['High tide is 5.2 ft at 4:17 in the morning.', 'Sunrise is 7:11 in the morning.', 'High water at 10:05 in Morro Bay.', 'Gusts 23 in the afternoon.', 'Seas drop to 5 in the late evening.', 'Seas ease to 3 ½ in the evening.',
    'Seas 5 ft at 9 s.', 'NW wind 10-15 kt.', '18 anglers had limits of rockfish Fri.', 'We had 9 lingcod.', 'Open water is calm.', 'Fish 40-120 ft.', 'Is Saturday worth it?'];
  // Opening hours of a place are no season. A season, a closure, a date or a size in the same sentence is still caught.
  pass.push('The ramp is open 6 am to 10 pm.', 'The park closes at 10 pm.', 'La rampa abre a las 6 am.', 'The gate opens at 5 am and closes at 10 pm.', 'The Embarcadero ramp is open 24 hours.',
    'The ramp at Morro Bay is open from 5:30 a.m. to sunset.', 'The harbor office is open Monday to Friday, 8 am to 5 pm.', 'The lot is open 6-10 pm, $5 a day.', 'The pier is open from 4 a.m. to 10 p.m. every day.',
    'La rampa está abierta de 5 am a 10 pm.', 'El parque cierra a las 10 de la noche.');
  fire.push('Lobster opens at 6 pm.', 'The season opens at 12:01 am.', 'Crab is closed until 8:01 a.m.', 'The pier is closed until 8:01 am January 2.', 'The harbor opens at 8:01 am.', 'The pier opens at 6 pm for lobster.',
    'The pier opens at 8:01 am January 2.', 'At the pier, lobster opens at 6 pm.', 'The pier in Avila lobster opens at 6 pm.', 'The park is closed from 5:00 p.m. to 9:00 a.m. on other days.', 'The ramp opens at 5 am and lobster opens at 6 pm.',
    'The ramp opens at 5 am, and lingcod must be 22 inches.', 'The ramp opens May 15.', 'The park is open through Dec 31.', 'El muelle abre a las 6 pm para langosta.', 'La langosta abre a las 6 pm.');
  for (const s of fire) assert.ok(statesRuleNumber(s), s);
  for (const s of pass) assert.ok(!statesRuleNumber(s), s);
  const hours = 'The ramp is open from 8 a.m. to 10 p.m. every day. Launching is free.';
  assert.deepEqual(rulesGuard(hours, 'en'), {text: hours, fired: false});
  const guarded = rulesGuard('Lingcod run big this week. They must be 22 inches, 2 fish limit. Good luck!', 'en');
  assert.deepEqual(guarded, {text: 'Lingcod run big this week. Check the current CDFW rules for that: {{link:rules}} Good luck!', fired: true});
  assert.equal(rulesGuard('Seas 5 ft.', 'en').fired, false);
  assert.match(rulesGuard('Tienen que medir 22 pulgadas.', 'es').text, /^Revisa las reglas vigentes de CDFW/);
});

test('stripMarkdown and capReply', () => {
  assert.equal(stripMarkdown('**Lings:** use a *big* swimbait\n- one\n- two\n# Head\n[page](https://x.test)'), 'Lings: use a big swimbait\none\ntwo\nHead\npage');
  const link = 'https://skippercast.com/ports/morro-bay?s=txt';
  const long = Array.from({length: 20}, (_, i) => `Sentence number ${i} is here.`).join(' ') + ' ' + link;
  const capped = capReply(long, [link]);
  assert.ok(capped.length <= 480); assert.ok(capped.endsWith(link)); assert.match(capped, /^Sentence number 0/);
  assert.equal(capReply('short', []), 'short');
});

// ---- consumer appliers --------------------------------------------------------------------

function batchOf(id) {
  const m = {id: 'm', body: {message_id: id}, attempts: 1, outcome: null, ack() { this.outcome = 'ack'; }, retry() { this.outcome = 'retry'; }};
  return {queue: ADVISOR_QUEUE_NAME, messages: [m], ackAll() {}, retryAll() {}};
}
function recorder(name = 'bluebubbles') { const sent = []; return {sent, name, async send(m) { sent.push(structuredClone(m)); return {providerId: `${name}-${sent.length}`, status: 'sent'}; }}; }

dbTest('consumer: STOP then START through the engine; nothing is sent while stopped', async () => {
  const {sql, env} = setup();
  seen(sql);
  const ch = recorder();
  const go = async body => { const m = inbound(sql, body, {status: 'queued'}); await quiet(() => consumeAdvisor(batchOf(m.id), env, {channel: ch, handler: engineHandler, now: () => T0})); return m; };
  await go('STOP');
  assert.equal(contactRow(sql).status, 'stopped');
  assert.deepEqual(ch.sent.map(m => m.text), ["SkipperCast: you're unsubscribed and won't get more texts. Reply START to resubscribe. In an emergency, call 911."]);
  await go('what is biting');
  assert.equal(ch.sent.length, 1, 'silence while stopped');
  await go('START');
  assert.equal(contactRow(sql).status, 'active');
  assert.match(ch.sent.at(-1).text, /^SkipperCast here\./);
});

// AGE-6621: the Twilio campaign promises that our first reply says who we are, the rates, and how to stop. Texts are stored,
// handled and retried in any order, so the welcome is one row per person: once, before the first answer, and no answer lost or doubled.
dbTest('consumer: a new person gets the welcome once, before any answer, and every answer once, however their texts are handled', async () => {
  const welcome = t('en', 'welcome'), help = t('en', 'help'), off = {ADVISOR_REPLIES_ENABLED: 'false'}, done = /^UPDATE advisor_messages SET status='done'/, answer = values => values.includes(help);
  for (const [channel, provider] of [['sms', 'twilio'], ['imessage', 'bluebubbles']]) for (const [name, go, answers, order = 'the welcome is first', welcomes = 1] of [
    ['one text', async f => { await f.run(f.text()); }, 1],
    ['two at once', async f => { const a = f.text(), b = f.text(); await f.run(a); await f.run(b); }, 2],
    ['two at once, the second handled first', async f => { const a = f.text(), b = f.text(); await f.run(b); await f.run(a); }, 2],
    ['two handled at the same moment', async f => { const a = f.text(), b = f.text(); await Promise.all([f.run(a), f.run(b)]); }, 2],
    ['two handled at the same moment, and the one without the welcome comes back for a retry', async f => { const a = f.text(), b = f.text(); assert.deepEqual(await Promise.all([f.run(a), f.run(b, {}, q => done.test(q))]), ['ack', 'retry']); assert.equal(await f.run(b), 'ack'); }, 2],
    ['an earlier text stored after a later one was answered', async f => { const b = f.text(); await f.run(b); const a = f.text(); f.sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(T0 - 5000), a); await f.run(a); }, 2],
    ['the answer could not be saved, then the retry', async f => { const a = f.text(); assert.equal(await f.run(a, {}, (_q, v) => answer(v)), 'retry'); assert.equal(await f.run(a), 'ack'); }, 1],
    ['the turn could not be closed, then the retry', async f => { const a = f.text(); assert.equal(await f.run(a, {}, q => done.test(q)), 'retry'); assert.equal(await f.run(a), 'ack'); }, 1],
    ['a retry after the text before it was held', async f => { const a = f.text(), b = f.text(); assert.equal(await f.run(b, {}, q => done.test(q)), 'retry'); await f.run(a, off); assert.equal(await f.run(b), 'ack'); }, 1],
    ['a first text while replies were off', async f => { await f.run(f.text(), off); await f.run(f.text()); }, 1],
    ['a first text with nothing in it, which gets no reply', async f => { await f.run(f.text('')); await f.run(f.text()); }, 1],
    ['a first text before the AI key was set', async f => { await f.run(f.text('any lingcod around the rock?')); await f.run(f.text()); }, 1, null],
    ['a text over the daily limit handled before the first one', async f => { const a = f.text(), b = f.text('any lingcod around the rock?'); await f.run(b, {ADVISOR_DAILY_MESSAGES_PER_CONTACT: '1'}); await f.run(a); }, 1, null],
    ['START handled before the text it followed', async f => { const a = f.text(), b = f.text('START'); await f.run(b); await f.run(a); }, 1],
    ['a START that comes back for a retry', async f => { const a = f.text('START'); assert.equal(await f.run(a, {}, q => done.test(q)), 'retry'); await f.run(a); await f.run(f.text()); }, 1],
    ['STOP, then a START that comes back for a retry', async f => { await f.run(f.text('STOP')); const a = f.text('START'); assert.equal(await f.run(a, {}, q => done.test(q)), 'retry'); await f.run(a); await f.run(f.text()); }, 1, null],
    ['FORGET ME first, then a question', async f => { await f.run(f.text('forget me')); await f.run(f.text()); }, 1, null],
    ['the provider refused the first welcome, and the next text sends it', async f => { f.refuse = 1; await f.run(f.text()); await f.run(f.text()); }, 2, null],
    ['a skipper invited them: that text said who we are', async f => {
      f.sql.prepare("INSERT INTO advisor_contacts(id,phone_hash,phone_enc,channel,last_seen_at,created_at,updated_at) SELECT 'skipper','other',phone_enc,channel,last_seen_at,created_at,updated_at FROM advisor_contacts").run();
      f.sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,created_at) VALUES('add','skipper','in','sms','add my deckhand','done',?)").run(iso(T0 - 60000));
      f.sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,in_reply_to,created_at) SELECT 'invite',id,'out','sms','Join the crew?','sent','add',? FROM advisor_contacts WHERE id<>'skipper'").run(iso(T0 - 60000));
      await f.run(f.text());
    }, 1, null, 0],
  ]) {
    const {sql, env} = setup({contact: {channel}, env: {ADVISOR_CHANNEL: provider, ADVISOR_NUMBER: '+18055550100'}}), sent = [];
    const f = {sql, refuse: 0, text: (body = 'HELP') => inbound(sql, body, {status: 'queued'}).id, async run(id, vars = {}, fails = () => false) {
      let failed = false;
      const db = {...env.DB, prepare(query) {
        const statement = env.DB.prepare(query), bind = statement.bind;
        statement.bind = (...values) => { if (!failed && fails(query, values)) { failed = true; throw Error('D1 failed'); } return bind.apply(statement, values); };
        return statement;
      }}, batch = batchOf(id);
      const phone = {name: provider, async send(m) { if (f.refuse-- > 0) return {providerId: null, status: 'failed', error: 'http-429'}; sent.push(m.files || m.text.includes('/contact.vcf') ? 'the card' : m.text); return {providerId: `p${sent.length}`, status: 'sent'}; }};
      await consumeAdvisor(batch, {...env, ...vars, DB: db}, {channel: phone, handler: engineHandler, now: () => T0, sleep: () => new Promise(resolve => setImmediate(resolve))});
      return batch.messages[0].outcome;
    }};
    await quiet(() => go(f));
    assert.equal(sent.filter(text => text === welcome).length, welcomes, `${name}: one welcome`);
    assert.equal(sent.filter(text => text === 'the card').length, name.includes('START') ? 0 : welcomes, `${name}: one contact card, none with START`);
    assert.equal(sent.filter(text => text === help).length, answers, `${name}: every answer once`);
    if (order) assert.equal(sent[0], welcome, `${name}: ${order}`);
  }
});

dbTest('consumer: a text that changes the stored language is answered once, also when its turn comes back for a retry', async () => {
  const {sql, env} = setup({contact: {channel: 'sms', language: 'es'}, env: {ADVISOR_CHANNEL: 'twilio', ANTHROPIC_API_KEY: 'k'}}), phone = recorder('twilio'), engine = {fetcher: fakeApi(Array.from({length: 6}, okTurn)).fetcher, feeds: fixtureFeeds(), clock: () => T0};
  inbound(sql, 'and what are the best days for this week?', {ago: 60, status: 'done'});   // so the next one is the second in English
  const id = inbound(sql, 'what is the wind like for the weekend?', {status: 'queued'}).id;
  let failures = 1;
  const db = {...env.DB, prepare(query) { if (/^UPDATE advisor_messages SET status='done'/.test(query) && contactRow(sql).language === 'en' && failures-- > 0) throw Error('D1 failed'); return env.DB.prepare(query); }};
  for (const _try of [1, 2]) await quiet(() => consumeAdvisor(batchOf(id), {...env, DB: db}, {channel: phone, handler: engineHandler, now: () => T0, engine}));
  assert.deepEqual([contactRow(sql).language, failures < 1, sql.prepare('SELECT status FROM advisor_messages WHERE id=?').get(id).status], ['en', true, 'done']);
  assert.equal(phone.sent.length, 1);
});

// AGE-6621: the same for what else a turn saves before it fails, and for an AI that does better the second time.
dbTest('consumer: a retry sends no second answer when the first try ended a photo offer or an old registration, or had been cut off', async () => {
  const offer = {step: 'offered', media_id: 'm1', asked_at: iso(T0 - 60000), id_offered: true}, old = {flow: 'register', step: 'name', draft: {}, asked_at: iso(T0 - 30 * 24 * 3600000)};
  const cut = {status: 200, body: {content: [{type: 'text', text: 'Do not cross it unless you'}], stop_reason: 'max_tokens', usage: {}}};
  for (const [name, key, value, replies] of [['a photo offer', 'advisor.share.', offer, [okTurn(), okTurn()]], ['an old registration', 'advisor.flow.', old, [okTurn(), okTurn()]], ['a cut-off answer', null, null, [cut, okTurn()]]]) {
    const {sql, env} = setup({contact: {channel: 'sms'}, env: {ADVISOR_CHANNEL: 'twilio', ANTHROPIC_API_KEY: 'k'}}), phone = recorder('twilio'), engine = {fetcher: fakeApi(replies).fetcher, feeds: fixtureFeeds(), clock: () => T0};
    seen(sql);
    const contact = contactRow(sql).id, saved = () => sql.prepare('SELECT COUNT(*) AS n FROM job_state WHERE key=?').get(key + contact).n;
    if (key) { sql.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?)').run(key + contact, JSON.stringify(value), iso(T0)); assert.equal(saved(), 1); }
    const id = inbound(sql, 'what is the wind like for the weekend?', {status: 'queued'}).id;
    let failures = 1;
    const db = {...env.DB, prepare(query) { if (/^UPDATE advisor_messages SET status='done'/.test(query) && failures-- > 0) throw Error('D1 failed'); return env.DB.prepare(query); }};
    for (const _try of [1, 2]) await quiet(() => consumeAdvisor(batchOf(id), {...env, DB: db}, {channel: phone, handler: engineHandler, now: () => T0, engine}));
    if (key) assert.equal(saved(), 0, `${name}: ended by the first try`);
    assert.deepEqual([failures < 1, sql.prepare('SELECT status FROM advisor_messages WHERE id=?').get(id).status, phone.sent.length], [true, 'done', 1], name);
  }
  // A review's receipt is a text too: one after it must not take its number and be left out.
  const {sql, env} = setup({contact: {channel: 'sms'}, env: {ADVISOR_CHANNEL: 'twilio'}}), phone = recorder('twilio'), id = inbound(sql, 'can a person look at this?', {status: 'queued'}).id;
  const handler = async () => ({actions: [{type: 'review_open', kind: 'conversation', refId: id, reason: 'needs_human', acknowledge: 'en'}, {type: 'send_text', text: 'What is your boat called?'}], intent: 'chat'});
  await quiet(() => consumeAdvisor(batchOf(id), env, {channel: phone, handler, now: () => T0}));
  assert.deepEqual(phone.sent.map(m => m.text), [t('en', 'escalated'), 'What is your boat called?']);
});

dbTest('consumer: an answer waits for a welcome another turn is still sending, and START after that is answered with it again', async () => {
  const {sql, env} = setup({contact: {channel: 'sms'}, env: {ADVISOR_CHANNEL: 'twilio'}}), sent = [], welcome = t('en', 'welcome'), help = t('en', 'help');
  let release, polls = 0, second;
  const held = new Promise(resolve => { release = resolve; });
  const phone = {name: 'twilio', async send(m) { if (m.text === welcome && !sent.length && !release.used) { release.used = true; second = go(b, async () => { if (++polls === 2) release(); }); await held; } sent.push(m.text); return {providerId: `p${sent.length}`, status: 'sent'}; }};
  const go = (id, wait = async () => {}) => consumeAdvisor(batchOf(id), env, {channel: phone, handler: engineHandler, now: () => T0, sleep: async () => { await wait(); await new Promise(resolve => setImmediate(resolve)); }});
  const a = inbound(sql, 'HELP', {status: 'queued'}).id, b = inbound(sql, 'HELP', {status: 'queued'}).id;
  await quiet(async () => { await go(a); await second; });
  assert.ok(polls >= 2, 'the second turn waited');
  assert.deepEqual([sent[0], sent.filter(text => text === welcome).length, sent.filter(text => text === help).length], [welcome, 1, 2]);
  await quiet(() => go(inbound(sql, 'START', {status: 'queued'}).id));
  assert.equal(sent.at(-1), welcome);
});

// AGE-6621: the queue does not keep order, and a turn that fails comes back 20 s later. YES also counts as START once stopped.
dbTest('consumer: a START or YES handled after a STOP that was sent later does not undo it; one sent after the STOP does', async () => {
  const bye = [t('en', 'stop_done'), t('es', 'stop_done')];
  for (const [name, before, stop, vars] of [
    ['the STOP is done', 'active', 'STOP', {}],
    ['the STOP is in other words', 'active', 'stop texting me', {}],
    ['the STOP came while replies were off', 'active', 'STOP', {ADVISOR_REPLIES_ENABLED: 'false'}],
    ['the STOP is still waiting to be confirmed', 'active', 'ALTO', {}],
    ['the STOP is stored but not handled yet', 'stopped', 'STOP', null],
    ['the STOP arrives while the START is being saved', 'stopped', 'STOP', null],
  ]) for (const old of ['START', 'YES']) {
    const {sql, env} = setup({contact: {status: before}}), phone = recorder(), label = `${old}: ${name}`;
    seen(sql);
    const deps = {channel: phone, handler: engineHandler, now: () => T0, sleep: async () => {}}, arrive = body => arrives(sql, env, body);
    const start = await arrive(old), run = (id, e = env, over = {}) => quiet(() => consumeAdvisor(batchOf(id), e, {...deps, ...over}));
    if (/^the STOP arrives/.test(name)) {
      let arrived = false;
      await run(start, {...env, DB: {...env.DB, prepare(query) {
        const statement = env.DB.prepare(query), save = statement.run;
        if (/^UPDATE advisor_contacts SET status='active'/.test(query)) statement.run = async () => { arrived = true; await run(await arrive(stop)); return save.call(statement); };
        return statement;
      }}});
      assert.ok(arrived, label);
    } else if (/still waiting/.test(name)) {
      // Another text is on its way, so the confirmation waits: the stop is saved, but its turn is not finished.
      sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,send_until,created_at) VALUES('o1','c1','out','imessage','x','sending',?,?)").run(iso(T0 + 1000), iso(T0));
      await run(await arrive(stop), env, {sleep: async () => { await run(start); sql.prepare("UPDATE advisor_messages SET status='sent',send_until=NULL WHERE id='o1'").run(); }});
    } else {
      const later = await arrive(stop);
      if (vars) await run(later, {...env, ...vars});
      await run(start);
    }
    assert.equal(contactRow(sql).status, 'stopped', label);
    assert.deepEqual(phone.sent.map(m => m.text).filter(text => !bye.includes(text)), [], `${label}: nothing but the confirmation`);
    // Fishing talk with the same word is not an opt-out, and the person's own later START always works.
    await arrive('stop by the dock at noon');
    await run(await arrive('START'));
    assert.equal(contactRow(sql).status, 'active', `${label}, then START`);
    assert.equal(phone.sent.at(-1).text, t('en', 'welcome'), label);
  }
});

dbTest('consumer: a STOP from someone an admin blocked is not answered, and holds when the block is lifted', async () => {
  const {setBlocked} = await import('../server/advisor/admin/skippers.ts');
  for (const [body, vars, after] of [['STOP', {}, 'stopped'], ['stop texting me', {}, 'stopped'], ['STOP', {ADVISOR_REPLIES_ENABLED: 'false'}, 'stopped'], ['what is biting', {}, 'active']]) {
    const {sql, env, db} = setup({env: vars}), phone = recorder();
    seen(sql);
    await quiet(() => setBlocked(db, 'c1', true, T0));
    const id = await arrives(sql, env, body);
    await quiet(() => consumeAdvisor(batchOf(id), env, {channel: phone, handler: engineHandler, now: () => T0}));
    assert.deepEqual([contactRow(sql).status, phone.sent], ['blocked', []], body);
    await quiet(() => setBlocked(db, 'c1', false, T0));
    assert.equal(contactRow(sql).status, after, body);
  }
});

dbTest('consumer: a STOP that crosses an admin block or unblock is never lost, whichever is saved first', async () => {
  const {setBlocked} = await import('../server/advisor/admin/skippers.ts');
  for (const first of [true, false]) for (const block of [true, false]) {
    const {sql, env, db} = setup(), label = `${block ? 'block' : 'unblock'}, ${first ? 'the STOP saved inside it' : 'it saved inside the STOP'}`;
    seen(sql);
    if (!block) await quiet(() => setBlocked(db, 'c1', true, T0));
    const stop = on => consumeAdvisor(batchOf(inbound(sql, 'STOP', {status: 'queued'}).id), {...env, DB: on}, {channel: recorder(), handler: engineHandler, now: () => T0});
    const admin = on => setBlocked(on, 'c1', block, T0);
    // The outer one has read everything it reads; the inner one runs whole just before each write of the outer one.
    let crossed = 0;
    const crossing = inner => ({...db, async batch(statements) { if (!crossed++) await inner(db); return db.batch(statements); }});
    await quiet(() => first ? admin(crossing(stop)) : stop(crossing(admin)));
    assert.ok(crossed, label);
    if (block) { assert.equal(contactRow(sql).status, 'blocked', label); await quiet(() => setBlocked(db, 'c1', false, T0)); }
    assert.equal(contactRow(sql).status, 'stopped', label);
  }
});

// AGE-6621: two messages from one person can be handled at the same time, and a model turn takes seconds.
dbTest('consumer: once someone opts out, only the one confirmation goes out, whichever message is handled first', async () => {
  const bye = t('es', 'stop_done'), fish = 'Lingcod are on the reefs.', rig = 'Rig a swimbait.';
  for (const [name, received, refused] of [
    ['a question arrives while the confirmation goes out', [bye], 0],
    ['ALTO arrives while the answer is being written', [bye], 2],
  ]) {
    const {sql, env} = setup({contact: {channel: 'sms'}, env: {ADVISOR_CHANNEL: 'twilio'}});
    seen(sql);
    const phone = recorder('twilio');
    let during = null;
    const answer = async () => { if (/written/.test(name)) await go('ALTO'); return {actions: [{type: 'send_text', text: fish}, {type: 'send_text', text: rig}], intent: 'chat'}; };
    const go = async body => {
      const m = inbound(sql, body, {status: 'queued'});
      const channel = {...phone, async send(out) {
        const sent = await phone.send(out);
        if (out.text === bye) { during = contactRow(sql).status; if (/^a question/.test(name)) await go('what is biting'); }
        return sent;
      }};
      await consumeAdvisor(batchOf(m.id), env, {channel, handler: body === 'ALTO' || /^a question/.test(name) ? engineHandler : answer, now: () => T0});
      return m.id;
    };
    const {value: id} = await quiet(() => go(/^a question/.test(name) ? 'ALTO' : 'what is biting'));
    assert.deepEqual(phone.sent.map(m => m.text), received, name);
    assert.equal(during, 'stopped', `${name}: saved before the confirmation goes out`);
    assert.equal(sql.prepare('SELECT status FROM advisor_messages WHERE id=?').get(id).status, 'done', `${name}: not retried`);
    assert.equal(sql.prepare("SELECT COUNT(*) n FROM advisor_messages WHERE direction='out' AND status='failed' AND error='stopped'").get().n, refused, name);
  }
});

// AGE-6621: the narrowest overlap, through the real Twilio adapter. The answer is marked as being handed over (claim.ts), then
// Twilio or its worker stalls. A text on its way cannot be called back, so it goes before the confirmation or not at all.
dbTest('consumer: ALTO while Twilio is slow to take an answer, or its sender stalls before the call: nothing follows the confirmation', async () => {
  const {createTwilio} = await import('../server/advisor/channels/twilio.ts'), {normalizePayload} = await import('../server/advisor/channels/bluebubbles.ts');
  const bye = t('es', 'stop_done'), fish = 'Lingcod are on the reefs.', phone_enc = await encryptPhone(await deriveKeys(KEY), '+1555' + '5550142');
  const gate = () => { let open; const opened = new Promise(resolve => { open = resolve; }); return {open, opened}; };
  const report = (c, data) => normalizePayload({type: 'updated-message', data: {isFromMe: true, tempGuid: c.outId, ...data}}, c.env);
  for (const [name, meanwhile, outlasts] of [
    ['nothing else happens', () => {}, false],
    ['the queue delivers the question again', c => c.again(), false],
    ['a delivery report arrives while the sender still has a photo to send', c => report(c, {isDelivered: true}), false],
    ['an error report, then the queue delivers the question again', async c => { await report(c, {error: 22}); await c.again(); }, false],
    ['the stall outlasts the wait', () => {}, true],
    ['the queue delivers the question again and the stall outlasts the wait', c => c.again(), true],
  ]) {
    const {sql, env} = setup({contact: {channel: 'sms', phone_enc}, env: {ADVISOR_CHANNEL: 'twilio', ADVISOR_PHONE_KEY: KEY,
      TWILIO_ACCOUNT_SID: 'AC' + '0'.repeat(32), TWILIO_AUTH_TOKEN: 'fixture', TWILIO_FROM: '+1555' + '5550100'}});
    seen(sql);
    const received = [], read = gate(), resume = gate();
    // A sender that outlasts the wait stalls right after its mark, before the call; the others are in the call.
    const twilio = createTwilio({fetcher: async (_url, init) => {
      if (!outlasts) await stall();
      received.push(new URLSearchParams(init.body).get('Body'));
      return Response.json({sid: 'SM' + String(received.length).padStart(32, '0'), status: 'queued'}, {status: 201});
    }});
    let now = T0, written = false, stuck = false, polls = 0;
    const stall = async () => { if (written && !stuck) { stuck = true; read.open(); await resume.opened; } };
    const stalled = {...env, DB: {...env.DB, prepare(query) {
      const statement = env.DB.prepare(query), run = statement.run;
      if (outlasts && query === MARK_HANDOFF) statement.run = async () => { const r = await run(); await stall(); return r; };
      return statement;
    }}};
    const go = (id, e, deps) => consumeAdvisor(batchOf(id), e, {channel: twilio, handler: engineHandler, now: () => now, sleep: async () => {}, ...deps});
    const question = inbound(sql, 'what is biting', {status: 'queued'}).id, outId = await outboundId(question, 0);
    const answers = async () => ({actions: [{type: 'send_text', text: fish}], intent: 'chat'});
    await quiet(async () => {
      const answer = go(question, stalled, {handler: async () => { written = true; return answers(); }});
      await read.opened;
      await meanwhile({env, outId, again: () => go(question, env, {handler: answers})});
      // Three seconds later the ALTO no longer waits for the mark (channels/claim.ts).
      sql.prepare("UPDATE advisor_messages SET sent_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 seconds') WHERE id=?").run(outId);
      await go(await arrives(sql, env, 'ALTO'), env, {sleep: async ms => {
        now += ms;
        if (!polls++) {
          assert.deepEqual([contactRow(sql).status, received], ['stopped', []], `${name}: the stop is saved at once; the confirmation waits`);
          await go(inbound(sql, 'and tomorrow?', {status: 'queued'}).id, env);
        }
        if (!outlasts && polls === 3) { resume.open(); await answer; }
      }});
      resume.open(); await answer;
    });
    assert.deepEqual(received, outlasts ? [bye] : [fish, bye], name);
    const {status, error} = sql.prepare('SELECT status,error FROM advisor_messages WHERE id=?').get(outId);
    assert.deepEqual([status, error], outlasts ? ['failed', 'status-unread'] : ['sent', null], name);
  }
});

dbTest('consumer: a crashed send delays the STOP confirmation only while it could still be alive; START during the wait cancels it', async () => {
  const bye = t('es', 'stop_done');
  for (const [name, until, during, received, waited] of [
    ['claimed 10 s ago', iso(T0 + SEND_MS - 10000), () => {}, [bye], SEND_MS - 10000 + SEND_SKEW_MS],
    ['claimed an hour ago', iso(T0 - 3600000), () => {}, [bye], 0],
    ['a row from before send_until', null, () => {}, [bye], 0],
    ['START meanwhile', iso(T0 + SEND_MS), sql => sql.prepare("UPDATE advisor_contacts SET status='active'").run(), [], SEND_MS + SEND_SKEW_MS],
  ]) {
    const {sql, env} = setup({contact: {channel: 'sms'}, env: {ADVISOR_CHANNEL: 'twilio'}});
    seen(sql);
    sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,send_until,created_at) VALUES('crashed','c1','out','sms','x','sending',?,?)").run(until, iso(T0));
    const phone = recorder('twilio');
    let now = T0;
    await quiet(() => consumeAdvisor(batchOf(inbound(sql, 'ALTO', {status: 'queued'}).id), env, {channel: phone, handler: engineHandler, now: () => now, sleep: async ms => { now += ms; during(sql); }}));
    assert.deepEqual(phone.sent.map(m => m.text), received, name);
    assert.ok(now - T0 >= waited && now - T0 <= waited + STOP_POLL_MS, `${name}: waited ${now - T0} ms`);
  }
});

// AGE-6621: whatever runs before the save can stall or fail, and until it is saved this person still gets texts.
dbTest('an opt-out is saved with the text itself, and its turn only confirms it: the photo sent with it is not fetched', async () => {
  const off = {ADVISOR_REPLIES_ENABLED: 'false'};
  for (const [name, body, vars, received] of [
    ['STOP', 'STOP', {}, [t('en', 'stop_done')]], ['ALTO', 'alto', {}, [t('es', 'stop_done')]], ['REVOKE', 'REVOKE', {}, [t('en', 'stop_done')]],
    ['STOP, replies off', 'STOP', off, []], ['REVOKE, replies off', 'REVOKE', off, []], ['a question', 'what is this', {}, null],
  ]) {
    const {sql, env} = setup({contact: {role: 'skipper'}, env: {ADVISOR_MEDIA: memoryBucket(), ...vars}}), phone = recorder();
    seen(sql); withBoat(sql);
    // A photo comes with it, and an older one is waiting for "can we share it?".
    sql.prepare("INSERT INTO advisor_media(id,contact_id,kind,mime,bytes,r2_key,sha256,publish_state,created_at) VALUES('m1','c1','image','image/jpeg',1,'advisor/media/c1/m1.jpg','','private',?)").run(iso(T0));
    sql.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?)').run('advisor.share.c1', JSON.stringify({step: 'offered', media_id: 'm1', asked_at: iso(T0)}), iso(T0));
    const id = await arrives(sql, env, body, [{mime: 'image/jpeg', providerRef: 'ref-2'}]);
    assert.deepEqual([contactRow(sql).status, sql.prepare('SELECT consent_revoked_at AS at FROM advisor_boats').get().at], [received ? 'stopped' : 'active', body === 'REVOKE' ? iso(T0) : null], `${name}: before its turn`);
    assert.equal(sql.prepare("SELECT COUNT(*) n FROM advisor_media WHERE message_id=?").get(id).n, 1, `${name}: the photo's row`);
    let fetched = 0;
    const batch = batchOf(id);
    await quiet(() => consumeAdvisor(batch, env, {channel: phone, handler: engineHandler, now: () => T0, sleep: async () => {}, fetchMediaByRef: async () => { fetched++; throw Error('HTTP 503'); }}));
    if (!received) { assert.ok(fetched, name); continue; }
    assert.deepEqual([contactRow(sql).status, batch.messages[0].outcome, phone.sent.map(m => m.text), fetched], ['stopped', 'ack', received, 0], name);
    if (!vars.ADVISOR_REPLIES_ENABLED) assert.equal(sql.prepare("SELECT 1 AS x FROM job_state WHERE key='advisor.share.c1'").get(), undefined, `${name}: the new photo still ends the older offer`);
  }
});

dbTest('only a text to us is an opt-out: the same word under a public post, or a second copy of the webhook, stops nobody', async () => {
  const {sql, env} = setup(), comment = {channel: 'instagram_comment', providerId: 'cm-1', from: 'igsid-1', text: 'STOP', media: []};
  assert.ok(await storeInbound(env, comment, new Date(T0)));
  assert.equal(sql.prepare("SELECT status FROM advisor_contacts WHERE ig_sid='igsid-1'").get().status, 'active');
  assert.ok(await storeInbound(env, {...comment, channel: 'instagram_dm', providerId: 'dm-1'}, new Date(T0)));
  assert.equal(sql.prepare("SELECT status FROM advisor_contacts WHERE ig_sid='igsid-1'").get().status, 'stopped');
  assert.equal(contactRow(sql).status, 'active', 'nobody else');
  // Two copies at once: both pass the first look, one is stored, and the START between them holds.
  sql.prepare("UPDATE advisor_contacts SET status='active' WHERE ig_sid='igsid-1'").run();
  const late = {...env, DB: {...env.DB, prepare(query) { const s = env.DB.prepare(query); if (/^SELECT id FROM advisor_messages WHERE channel/.test(query)) s.first = async () => null; return s; }}};
  assert.equal(await storeInbound(late, {...comment, channel: 'instagram_dm', providerId: 'dm-1'}, new Date(T0 + 1000)), null);
  assert.equal(sql.prepare("SELECT status FROM advisor_contacts WHERE ig_sid='igsid-1'").get().status, 'active');
});

// AGE-6621: the same send-time check covers an admin's block and an erase, which removes the row.
dbTest('consumer: an answer being written is not sent to someone blocked or erased meanwhile', async () => {
  const {forgetContact} = await import('../server/advisor/contacts.ts');
  const text = 'Lingcod are on the reefs.';
  for (const [name, change, received] of [
    ['nothing changed', () => {}, [text]],
    ['blocked', sql => sql.prepare("UPDATE advisor_contacts SET status='blocked' WHERE id='c1'").run(), []],
    ['erased', (_sql, env) => forgetContact(env.DB, undefined, 'c1', new Date(T0)), []],
  ]) {
    const {sql, env} = setup({contact: {channel: 'sms'}, env: {ADVISOR_CHANNEL: 'twilio'}});
    seen(sql);
    const phone = recorder('twilio'), m = inbound(sql, 'what is biting', {status: 'queued'});
    const handler = async () => { await change(sql, env); return {actions: [{type: 'send_text', text}], intent: 'chat'}; };
    await quiet(() => consumeAdvisor(batchOf(m.id), env, {channel: phone, handler, now: () => T0}));
    assert.deepEqual(phone.sent.map(s => s.text), received, name);
  }
});

dbTest('consumer: REVOKE opts out like STOP: past the daily cap, with replies off, and a boat owner also withdraws photo consent', async () => {
  const go = async (sql, env, body = 'REVOKE') => { const ch = recorder('twilio'), id = await arrives(sql, env, body); await quiet(() => consumeAdvisor(batchOf(id), env, {channel: ch, handler: engineHandler, now: () => T0})); return ch.sent; };
  const twilio = {ADVISOR_CHANNEL: 'twilio'};
  // Twilio has already confirmed it, so nothing is sent and no refusal (21610) comes back to stop the contact for us.
  for (const [name, env] of [['ordinary texter', twilio], ['over the cap', {...twilio, ADVISOR_DAILY_MESSAGES_PER_CONTACT: '1'}]]) {
    const s = setup({contact: {channel: 'sms'}, env});
    for (let i = 0; i < 3; i++) inbound(s.sql, 'earlier today', {ago: 10 + i, status: 'done'});
    assert.deepEqual(await go(s.sql, s.env), [], name);
    assert.equal(contactRow(s.sql).status, 'stopped', name);
  }
  // Replies switched off: nothing is answered, but an opt-out sent meanwhile must hold when they come back on.
  for (const [body, status] of [['REVOKE', 'stopped'], ['alto', 'stopped'], ['what is biting', 'active']]) {
    const s = setup({contact: {channel: 'sms'}, env: {...twilio, ADVISOR_REPLIES_ENABLED: 'false'}});
    assert.deepEqual(await go(s.sql, s.env, body), [], body);
    assert.equal(contactRow(s.sql).status, status, body);
  }
  // A message held while replies are off is never handled later, so the owner's consent is withdrawn then too. Only REVOKE does it.
  for (const [name, env, body, revokedAt, status] of [['replies on', twilio, 'REVOKE', iso(T0)], ['replies off', {...twilio, ADVISOR_REPLIES_ENABLED: 'false'}, 'Revoke', iso(T0)],
    ['replies off, STOP', {...twilio, ADVISOR_REPLIES_ENABLED: 'false'}, 'STOP', null], ['after an earlier STOP', twilio, 'REVOKE', iso(T0), 'stopped'], ['STOP twice', twilio, 'STOP', null, 'stopped']]) {
    const s = setup({contact: {channel: 'sms', role: 'skipper', ...(status ? {status} : {})}, env});
    withBoat(s.sql);
    assert.deepEqual(await go(s.sql, s.env, body), [], name);
    assert.equal(contactRow(s.sql).status, 'stopped', name);
    assert.equal(s.sql.prepare("SELECT consent_revoked_at AS at FROM advisor_boats WHERE id='b1'").get().at, revokedAt, name);
  }
});

/** c1 owns a verified boat with photo consent and one approved post. */
function withBoat(sql) {
  sql.prepare(`INSERT INTO advisor_boats(id,slug,name,port,region,owner_contact_id,status,consent_photos_at,created_at,updated_at) VALUES('b1','sea-example','Sea Example','morro-bay','morro-bay','c1','verified',?,?,?)`).run(iso(T0 - 86400000), iso(T0), iso(T0));
  sql.prepare("UPDATE advisor_contacts SET boat_id='b1' WHERE id='c1'").run();
  sql.prepare(`INSERT INTO advisor_posts(id,kind,region,boat_id,media_json,caption,targets_json,status,created_by,created_at,updated_at) VALUES('p1','photo','morro-bay','b1','["m1"]','C','["instagram"]','approved','engine',?,?)`).run(iso(T0), iso(T0));
}

// AGE-6621: the stop must not wait for the photo work, or be lost with it.
dbTest('consumer: a boat owner\'s REVOKE stops the texts before any photo work, and a retry finishes photo work that failed', async () => {
  const off = {ADVISOR_REPLIES_ENABLED: 'false'}, twilio = {ADVISOR_CHANNEL: 'twilio'};
  const lookup = /^SELECT \* FROM advisor_boats WHERE id=\? AND owner_contact_id=\?/;
  for (const [name, channel, vars, work, received] of [
    ['boat lookup fails', 'sms', twilio, lookup, []],
    ['boat lookup fails on the relay', 'imessage', {}, lookup, [t('en', 'stop_done')]],
    ['boat lookup fails, replies off', 'sms', {...twilio, ...off}, lookup, []],
    ['consent write fails', 'sms', twilio, /^UPDATE advisor_boats SET consent_revoked_at/, []],
    ['posts write fails', 'sms', twilio, /^UPDATE advisor_posts SET status='rejected'/, []],
    ['on the relay, where we confirm', 'imessage', {}, /^UPDATE advisor_boats SET consent_revoked_at/, [t('en', 'stop_done')]],
    ['replies off', 'sms', {...twilio, ...off}, /^UPDATE advisor_boats SET consent_revoked_at/, []],
  ]) {
    const {sql, env} = setup({contact: {channel, role: 'skipper'}, env: vars});
    seen(sql); withBoat(sql);
    const phone = recorder(), deps = {channel: phone, handler: engineHandler, now: () => T0};
    let failed = false;
    const failing = {...env, DB: {...env.DB, prepare(query) {
      const statement = env.DB.prepare(query);
      if (work.test(query)) statement.first = statement.run = async () => {
        // While it is pending, another worker handles a question. It has replies on, so an active contact would get an answer.
        await consumeAdvisor(batchOf(inbound(sql, 'what is biting', {status: 'queued'}).id), {...env, ADVISOR_REPLIES_ENABLED: 'true'}, deps);
        failed = true; throw Error('D1 failed');
      };
      return statement;
    }}};
    const batch = batchOf(await arrives(sql, env, 'REVOKE')), post = () => sql.prepare("SELECT status FROM advisor_posts WHERE id='p1'").get().status;
    await quiet(() => consumeAdvisor(batch, failing, deps));
    assert.deepEqual([failed, batch.messages[0].outcome, contactRow(sql).status, post()], [true, 'retry', 'stopped', 'approved'], name);
    assert.deepEqual(phone.sent.map(m => m.text), received, name);
    await quiet(() => consumeAdvisor(batch, env, deps));
    assert.deepEqual([batch.messages[0].outcome, contactRow(sql).status, post()], ['ack', 'stopped', 'rejected'], `${name}: retried`);
    assert.equal(sql.prepare("SELECT consent_revoked_at AS at FROM advisor_boats WHERE id='b1'").get().at, iso(T0), name);
    assert.deepEqual(phone.sent.map(m => m.text), received, `${name}: the retry sends nothing more`);
  }
});

dbTest('consumer: forget sends the confirmation first, then deletes everything about the contact', async () => {
  const {sql, env} = setup({env: {ADVISOR_MEDIA: memoryBucket({'advisor/media/c1/m1.jpg': 'x', 'advisor/exports/c1/2026-10-01.json': '{}'})}});
  seen(sql);
  const ask = inbound(sql, 'forget me', {ago: 2, intent: 'forget.ask', status: 'done'});
  void ask;
  const ch = recorder();
  const m = inbound(sql, 'delete', {status: 'queued'});
  await quiet(() => consumeAdvisor(batchOf(m.id), env, {channel: ch, handler: engineHandler, now: () => T0}));
  assert.deepEqual(ch.sent.map(x => x.text), ['Done. Everything I had about this number is erased. Text me anytime to start fresh.']);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM advisor_contacts').get().n, 0);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM advisor_messages').get().n, 0);
  assert.equal(env.ADVISOR_MEDIA.objects.size, 0);
});

dbTest('consumer: export writes the JSON to R2 and texts a signed 24 h link that the route serves', async () => {
  const bucket = memoryBucket();
  const {sql, env} = setup({env: {ADVISOR_MEDIA: bucket, ADVISOR_PHONE_KEY: KEY}});
  seen(sql);
  const ch = recorder();
  const m = inbound(sql, 'send me my data', {status: 'queued'});
  await quiet(() => consumeAdvisor(batchOf(m.id), env, {channel: ch, handler: engineHandler, now: () => T0}));
  const key = 'advisor/exports/c1/2026-10-03.json';
  assert.ok(bucket.objects.has(key));
  const data = JSON.parse(new TextDecoder().decode(bucket.objects.get(key).bytes));
  assert.equal(data.contact.id, 'c1'); assert.ok(!JSON.stringify(data).includes('ENC'), 'phone_enc never exported');
  const [text] = ch.sent.map(x => x.text);
  // Hardening: the token is the fragment of /my-data, never a path segment.
  const url = /https:\/\/skippercast\.com\/my-data#([\w-]+)$/.exec(text);
  assert.ok(url, text);
  assert.ok(!text.includes('/api/advisor/export/'), 'no token in a path');
  const keys = await deriveKeys(KEY);
  const token = url[1];
  assert.deepEqual(await verifyExportToken(keys, token, T0), {contactId: 'c1', key});
  assert.equal(await verifyExportToken(keys, token, T0 + 24 * 3600000 + 1000), null, 'expires after 24 h');
  assert.equal(await verifyExportToken(keys, token.slice(0, -2) + (token.endsWith('A') ? 'BB' : 'AA'), T0), null, 'tampered');
  // The route (now-relative expiry, so mint a fresh token).
  const fresh = await mintExportToken(keys, 'c1', key);
  const assets = {ASSETS: {fetch: async () => new Response('', {status: 404})}, ...env};
  const post = token => worker.fetch(new Request('https://skippercast.com/api/advisor/export', {method: 'POST', headers: {'X-Export-Token': token}}), assets);
  const response = await post(fresh);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('Content-Disposition'), 'attachment; filename="skippercast-data.json"');
  assert.equal((await response.json()).contact.id, 'c1');
  assert.equal((await post('nope')).status, 404);
  assert.equal((await post('')).status, 404);
  // Links already sent in the old form: 410 for a genuine token (until 7 days past its expiry), never the data; anything else 404.
  const old = await worker.fetch(new Request(`https://skippercast.com/api/advisor/export/${fresh}`), assets);
  assert.equal(old.status, 410);
  assert.match((await old.json()).error, /replaced/);
  const stale = await mintExportToken(keys, 'c1', key, Date.now() - 9 * 24 * 3600000);
  assert.equal((await worker.fetch(new Request(`https://skippercast.com/api/advisor/export/${stale}`), assets)).status, 404, 'past the 7 days');
  const bad = await worker.fetch(new Request('https://skippercast.com/api/advisor/export/nope'), assets);
  assert.equal(bad.status, 404);
  assert.throws(() => exportKey('c1', 'yesterday'));
  await assert.rejects(mintExportToken(keys, 'c2', key), /invalid export/, 'a key of another contact');
});

dbTest('consumer: send_file attaches on BlueBubbles and falls back to the link elsewhere', async () => {
  const {sql, env} = setup();
  seen(sql);
  const action = {type: 'send_file', name: 'SkipperCast.vcf', mime: 'text/vcard', inlineBytes: Buffer.from('BEGIN:VCARD').toString('base64'), caption: "Here's my contact card.", fallbackUrl: 'https://skippercast.com/contact.vcf'};
  const bb = recorder('bluebubbles'), tw = recorder('twilio');
  const one = inbound(sql, 'x', {status: 'queued'});
  await quiet(() => consumeAdvisor(batchOf(one.id), env, {channel: bb, handler: async () => ({actions: [action], intent: 'test'}), now: () => T0}));
  assert.deepEqual(bb.sent[0].files, [{name: 'SkipperCast.vcf', mime: 'text/vcard', base64: action.inlineBytes}]);
  assert.equal(bb.sent[0].text, "Here's my contact card.");
  const two = inbound(sql, 'y', {status: 'queued'});
  await quiet(() => consumeAdvisor(batchOf(two.id), env, {channel: tw, handler: async () => ({actions: [action], intent: 'test'}), now: () => T0}));
  assert.equal(tw.sent[0].text, "Here's my contact card. https://skippercast.com/contact.vcf"); assert.equal(tw.sent[0].files, undefined);
});

// ---- golden conversations (11 § engine golden conversations 1-9) ------------------------

const conversations = readdirSync(new URL('./fixtures/advisor/engine/conversations/', import.meta.url)).filter(f => f.endsWith('.json')).sort();
test('golden conversations 1, 2 (en, es), 3, 4, 5 and 6-9 exist', () => {
  // TA-I1: 2 up to the consent step, 3 the crew add and remove; TA-I2: 2 on through the count board, Y, a correction and a catch photo, 3 the crew member's board.
  // TA-I3: 4, the angler's fish IDs and photo sharing. TA-A1: 1, the new angler's "what's biting", home port and planning question.
  // TA-A6: 5, a Spanish angler end to end (daily answer, planning, fish ID with Spanish cues, sharing, help).
  for (const n of ['01-new-angler', '02-skipper-registers', '02-skipper-registers-es', '03-crew', '04-fish-id', '05-spanish-angler', '06-stop-start-help-forget', '07-off-topic-abuse-injection', '08-caps', '09-web-phone-link']) assert.ok(conversations.includes(`${n}.json`), n);
});

for (const file of conversations) {
  dbTest(`golden conversation ${file}`, async () => {
    const convo = read(`./fixtures/advisor/engine/conversations/${file}`);
    const contact = convo.contact ?? {};
    const {sql, env} = setup({contact, env: {ANTHROPIC_API_KEY: 'k', ADVISOR_PHONE_KEY: KEY, ADVISOR_MEDIA: memoryBucket(), ...convo.env}});
    if (convo.seen !== false) seen(sql);
    // TA-I1: boats that exist before the conversation (golden 3's verified boat).
    for (const b of convo.boats ?? []) sql.prepare(`INSERT INTO advisor_boats(id,slug,name,port,region,owner_contact_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(b.id, b.slug, b.name, b.port, b.region ?? 'morro-bay', b.owner ?? null, b.status ?? 'pending', iso(T0 - 86400000), iso(T0 - 86400000));
    // TA-I3: rules rows the conversation quotes (golden 4), jurisdiction-wide like the importer writes them.
    for (const [i, r] of (convo.rules ?? []).entries()) sql.prepare(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,size_min_in,size_max_in,bag_limit,bag_notes,season_open,season_close,depth_limit_ft,area_notes,gear_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
      VALUES(?,'*','california-central',?,?,?,?,?,NULL,?,?,?,NULL,NULL,'CDFW Central Region rules','https://wildlife.ca.gov/Fishing/Ocean/Regulations/Fishing-Map/Central',?,?,?,'test',?)`)
      .run(`rule${i}`, r.species_key, r.species_label, r.size_min_in ?? null, r.size_max_in ?? null, r.bag_limit ?? null, r.season_open ?? null, r.season_close ?? null, r.depth_limit_ft ?? null, r.reviewed_at, r.review_due, r.status, iso(T0));
    const keys = await deriveKeys(KEY);
    // Slice 8: trip days the contact already had (golden 9: they move with the web phone link).
    for (const [i, x] of (convo.trips ?? []).entries()) sql.prepare('INSERT INTO advisor_trip_outcomes(id,contact_id,port,trip_date,angler,created_at) VALUES(?,?,?,?,?,?)')
      .run(`trip${i}`, contact.id ?? 'c1', x.port, x.trip_date, x.angler, iso(T0));
    const byNumber = async e164 => sql.prepare('SELECT * FROM advisor_contacts WHERE phone_hash=?').get(await phoneHash(keys, e164));
    const phoneChannel = recorder('bluebubbles'), webChannel = recorder('web');
    // TA-I2: a model entry {"vision": "<file>"} replays a vision fixture (tests/fixtures/advisor/vision/) through the same fetcher.
    const api = fakeApi(convo.turns.flatMap(turn => turn.model ?? []).map(r => r.vision ? {status: 200, body: read(`./fixtures/advisor/vision/${r.vision}`)} : r));
    let step = 0, randomValue = convo.random ?? 0.123456;
    for (const turn of convo.turns) {
      step++;
      // TA-I1: `from` is another sender's number (a crew member texting back).
      const who = turn.from ? await byNumber(turn.from) : contactRow(sql, contact.id ?? 'c1');
      assert.ok(who, `step ${step}: the contact exists`);
      const phoneBefore = phoneChannel.sent.length, apiBefore = api.requests.length;
      // TA-I2: `media` is the message's stored photos ({id, image}: a PNG under tests/fixtures/advisor/vision/images/), already downloaded.
      for (const x of turn.media ?? []) {
        const bytes = readFileSync(new URL(`./fixtures/advisor/vision/images/${x.image}`, import.meta.url)), key = `advisor/media/${who.id}/${x.id}.png`;
        env.ADVISOR_MEDIA.objects.set(key, {bytes: new Uint8Array(bytes), httpMetadata: {}});
        sql.prepare(`INSERT INTO advisor_media(id,contact_id,boat_id,kind,mime,bytes,r2_key,sha256,publish_state,created_at) VALUES(?,?,?,'image','image/png',?,?,'x','private',?)`)
          .run(x.id, who.id, who.boat_id ?? null, bytes.length, key, iso(T0));
      }
      const m = inbound(sql, turn.in ?? null, {contact: who.id, status: 'queued', ago: -(step / 60), media: turn.media ? turn.media.map(x => x.id) : null});
      const before = {phone: phoneChannel.sent.length, web: webChannel.sent.length};
      const actions = [];
      const handler = async input => { const r = await engineHandler(input); actions.push(...r.actions); return r; };
      const isWeb = !who.phone_enc;
      await quiet(() => consumeAdvisor(batchOf(m.id), env, {
        channel: isWeb ? webChannel : undefined, channelFor: () => phoneChannel, handler, now: () => T0 + step * 1000,
        engine: {fetcher: api.fetcher, clock: () => T0 + step * 1000, sleep: async () => {}, random: () => randomValue, feeds: fixtureFeeds()},   // TA-A1: the daily answer and data tools read the feed fixtures
      }));
      const replies = (isWeb ? webChannel : phoneChannel).sent.slice(isWeb ? before.web : before.phone).map(x => x.text ?? '');
      const reply = replies.join('\n');
      const e = turn.expect;
      const row = sql.prepare('SELECT intent,status,error FROM advisor_messages WHERE id=?').get(m.id);
      const intent = row?.intent;
      if (row && row.status !== 'done') assert.fail(`step ${step}: ${row.status} ${row.error}`);
      if (e.intent) assert.equal(intent, e.intent, `step ${step} intent`);
      for (const s of e.reply_contains ?? []) assert.ok(reply.includes(s), `step ${step}: "${s}" in "${reply}"`);
      for (const s of e.reply_not_contains ?? []) assert.ok(!reply.includes(s), `step ${step}: "${s}" not in "${reply}"`);
      if (e.no_reply) assert.equal(replies.length, 0, `step ${step}: silent`);
      if (e.actions) assert.deepEqual([...new Set(actions.map(a => a.type))].sort(), [...e.actions].sort(), `step ${step} actions`);
      if (e.status) assert.equal(contactRow(sql, who.id)?.status, e.status, `step ${step} status`);
      if (e.review) assert.ok(sql.prepare('SELECT 1 FROM advisor_reviews WHERE reason=?').get(e.review), `step ${step} review ${e.review}`);
      if (e.code_texted) {
        const code = phoneChannel.sent.at(-1).text;
        assert.match(code, /^Your SkipperCast code is \d{6}\. If you didn't ask for it, ignore this text\.$/);
        const pending = JSON.parse(sql.prepare('SELECT value FROM job_state WHERE key=?').get(linkKey(who.id)).value);
        assert.equal(pending.code_hash, await sha256(/\d{6}/.exec(code)[0]), 'only the hash is stored');
        assert.ok(!sql.prepare("SELECT body FROM advisor_messages WHERE direction='out'").all().some(r => /\d{6}/.test(r.body ?? '')), 'the code is never stored in clear');
      }
      if (e.merged) {
        const phone = sql.prepare('SELECT * FROM advisor_contacts WHERE phone_hash=?').get(await phoneHash(await deriveKeys(KEY), e.merged));
        assert.ok(phone, 'phone contact exists');
        assert.equal(sql.prepare("SELECT COUNT(*) n FROM advisor_contacts WHERE id=?").get(who.id).n, 0, 'the web contact is gone');
        assert.equal(sql.prepare("SELECT COUNT(*) n FROM advisor_messages WHERE contact_id=?").get(who.id).n, 0);
        assert.ok(sql.prepare("SELECT COUNT(*) n FROM advisor_messages WHERE contact_id=? AND direction='in'").get(phone.id).n >= 3, 'web history moved');
        assert.equal(phone.web_session, contact.web_session, 'the web session now belongs to the phone contact');
        assert.deepEqual(sql.prepare('SELECT id,contact_id FROM advisor_trip_outcomes ORDER BY id').all().map(r => [r.id, r.contact_id]),
          (convo.trips ?? []).map((_, i) => [`trip${i}`, phone.id]), 'trip days and answers moved to the phone contact');
      }
      if (e.contact_gone) assert.ok(!contactRow(sql, who.id), 'the contact is gone');
      // TA-I1: a text to another number (the crew invite), rows in D1, and the model's contact brief.
      for (const x of e.texted ?? []) {
        const target = await byNumber(x.to);
        assert.ok(target, `step ${step}: a contact for the texted number`);
        const hit = phoneChannel.sent.slice(phoneBefore).find(m => m.to === target.phone_enc);
        assert.ok(hit, `step ${step}: a text went to that number`);
        for (const part of x.contains ?? []) assert.ok(hit.text.includes(part), `step ${step}: "${part}" in "${hit.text}"`);
      }
      for (const q of e.rows ?? []) assert.deepEqual({...sql.prepare(q.sql).get()}, q.row, `step ${step}: ${q.sql}`);
      for (const part of e.tool_results_exclude ?? []) for (const request of api.requests.slice(apiBefore))
        for (const block of request.messages.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(b => b.type === 'tool_result'))
          assert.ok(!block.content.includes(part), `step ${step}: the tool result never echoes "${part}"`);
      for (const part of e.brief_contains ?? []) {
        const request = api.requests.slice(apiBefore)[0];
        assert.ok(request, `step ${step}: a model call`);
        assert.ok(userBrief(request).includes(part), `step ${step}: "${part}" in the brief`);
      }
    }
    assert.equal(api.remaining(), 0, 'every recorded model response was used');
    void encryptPhone; void outboundId;
  });
}

dbTest('runInline with the engine: a new contact without an API key gets the warm-up text only', async () => {
  const {sql, env} = setup();
  const ch = recorder();
  const m = inbound(sql, 'hi', {status: 'queued'});
  await quiet(() => runInline(env, m.id, {channel: ch, handler: engineHandler}));
  assert.deepEqual(ch.sent.map(x => x.text), ['SkipperCast is warming up. Check back soon. Reply STOP to end all texts.']);
});
