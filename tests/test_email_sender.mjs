// K-08, the way out by email: the real Worker app, cron, queue and trip check on a memory database, and the email module's own made-up Postmark
// (tests/fixtures/shared-email). Made-up people, example.com addresses, made-up keys; nothing leaves this computer.
import {hashAddress} from '../server/shared/email/postmark.ts';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fakePostmark, statusCall} from './fixtures/shared-email/fake-postmark.ts';
import {clock, D1_QUERIES, HOUR, MINUTE, notice} from './helpers/trip-clock.mjs';

const {app} = await import('../server/app.ts');
const {emailOf, plugs} = await import('../server/trip-plugs.ts');
const {emailSender} = await import('../server/email.ts');
const {idOf} = await import('../server/shared/email/postmark.ts');
const {hash} = await import('../server/http.ts');
const {checkOwnerTrips, checkTrips} = await import('../server/trips.ts');
const {stopWatching} = await import('../server/trip-page.ts');
const {TRIP_TERMS} = await import('../web/trip-page-terms.ts');
const {EMAIL_COPY} = await import('../web/account-email-copy.ts');

const ORIGIN = 'https://skippercast.com', POSTMARK = 'https://api.postmarkapp.com', realFetch = globalThis.fetch;
const pacific = (date, hour, minute = 0) => Date.parse(`${date}T00:00:00-07:00`) + hour * HOUR + minute * MINUTE;
const THU = '2027-04-01', FRI = '2027-04-02', DAY = '2027-04-03', ZONE = 'PZZ645';
const PAT = 'pat@example.com', OWN = {travel_mode: 'boat', boat_length_ft: 18, launch_point: 'morro-bay-public-launch', morning_hour: 4};
const PASSWORD = 'made-up-password-'.repeat(3), WITHIN = /WITHIN your limits/;
const settingsOf = token => ({EMAIL_NOTICE_LIVE: 'true', POSTMARK_SERVER_TOKEN: token, EMAIL_FROM: 'trips@skippercast.example.com', EMAIL_REPLY_TO: 'hello@skippercast.example.com', EMAIL_HASH_KEY: 'made-up-hash-key-'.repeat(3), EMAIL_LINK_KEY: 'made-up-link-key-'.repeat(3)});
const advisory = (from = pacific(DAY, 5)) => ({[ZONE]: [notice('Small Craft Advisory', ZONE, from, pacific(DAY, 20))]});

/** Email on, push off: nobody here has a phone. */
async function world(t, start = pacific(THU, 12), {on = true} = {}) {
  const s = clock(t, start), postmark = await fakePostmark(), before = {...plugs}, elsewhere = globalThis.fetch;
  t.after(() => { postmark.close(); Object.assign(plugs, before); assert.ok(!/@|example\.com/.test(s.logs.join('\n')), 'an address is in a log line: ' + s.logs.join('\n')); });
  postmark.is.now = () => s.now;
  Object.assign(s, {postmark, calls: 0, onFetch: null, channels: ['push', 'email']});
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input.url ?? input);
    if (!url.startsWith(POSTMARK)) return elsewhere(input, init);
    s.calls++; await s.onFetch?.(url);
    return realFetch(postmark.api + url.slice(POSTMARK.length), init);
  });
  Object.assign(plugs, {memberOf: async () => ({channels: s.channels, anyHour: false, plan: 'paying', since: start - 30 * 24 * HOUR}), waitMs: 12000});
  Object.assign(s.env, {IDENTITY_PROVIDER: 'skippercast', ASSETS: {fetch: async () => new Response('', {status: 404})}}, on ? {...settingsOf(postmark.token), EMAIL_STATUS_PASSWORD: PASSWORD} : {});
  let cookie = '';
  s.send = async (path, {method = 'GET', body, form, headers = {}} = {}) => {
    const response = await app.fetch(new Request(ORIGIN + path, {method, headers: {'CF-Connecting-IP': '198.51.100.7', ...cookie ? {Cookie: cookie} : {}, ...method === 'GET' ? {} : {Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin'}, ...body ? {'Content-Type': 'application/json'} : form ? {'Content-Type': 'application/x-www-form-urlencoded'} : {}, ...headers}, ...body ? {body: JSON.stringify(body)} : form ? {body: ''} : {}}), s.env);
    for (const set of response.headers.getSetCookie()) cookie = set.split(';')[0];
    const text = await response.text(); let data = null; try { data = JSON.parse(text); } catch { /* a page */ }
    return {status: response.status, text, data};
  };
  s.status = (event, password = PASSWORD, from) => app.fetch(new Request(ORIGIN + '/email/status', statusCall(event, password, from)), s.env);
  /** An account with a confirmed address and a trip, and no phone. */
  s.member = (owner = 'pat', email = PAT) => {
    s.sql.prepare('INSERT INTO users(id,created_at) VALUES(?,?)').run(owner, new Date(start).toISOString());
    if (email) s.sql.prepare('INSERT INTO account_email(user_id,email,verified_at) VALUES(?,?,?)').run(owner, email, new Date(start).toISOString());
    s.trip(owner, DAY, 6, 13, OWN); s.sql.exec('DELETE FROM subscriptions');
  };
  s.rows = (table = 'trip_message') => s.sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(r => ({...r}));
  s.states = () => s.rows().map(r => `${r.kind} ${r.email}`);
  s.to = to => s.sql.prepare('UPDATE account_email SET email=?').run(to);
  s.dump = () => JSON.stringify(s.sql.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(({name}) => [name, s.rows(`"${name}"`)]));
  s.direct = (ref, body = 'Made up.') => { return plugs.email.send(s.env, {owner: 'pat', ref, subject: 'SkipperCast trip update', body}); };
  return s;
}
const REF = 'a1'.repeat(32), REF2 = 'b2'.repeat(32);

test('sign in by a link that came by email, then a watched trip from the first message to the launch, email on and push off', async t => {
  const s = await world(t), {sent} = s.postmark;
  assert.equal((await s.send('/api/session')).data.email_link, true);
  assert.equal((await s.send('/api/email-link', {method: 'POST', body: {email: PAT}})).status, 202);
  assert.equal(sent.length, 1); const letter = sent[0], path = /https:\/\/skippercast\.com(\/sign-in\/([0-9a-f]{64}))/.exec(letter.TextBody);
  assert.deepEqual([letter.To, letter.From, letter.ReplyTo, letter.MessageStream, letter.TrackLinks, letter.TrackOpens], [PAT, '"SkipperCast" <trips@skippercast.example.com>', 'hello@skippercast.example.com', 'outbound', 'None', false]);
  assert.ok(!JSON.stringify([letter.Metadata, s.rows('email')]).includes(path[2]) && !JSON.stringify(s.rows('email')).includes(PAT), 'neither the link nor the address is kept with the email');
  assert.equal((await s.send(path[1], {method: 'POST', form: true})).status, 303);
  assert.equal((await s.send('/api/session')).data.signedIn, true);
  assert.deepEqual((await s.send('/api/email-link')).data, {available: true, email: PAT});
  assert.equal((await s.send('/api/terms', {method: 'POST', body: {version: TRIP_TERMS.version, lang: 'en'}})).status, 201);
  const saved = await s.send('/api/trips', {method: 'POST', body: {region: 'morro-bay', point: 'central', species: 'reef', date: DAY, start_hour: 6, end_hour: 13, wind_limit: 12, gust_limit: 18, sea_limit: 6, ...OWN}});
  assert.equal(saved.status, 201, saved.text);
  await s.run(pacific(DAY, 6), now => { if (now >= pacific(DAY, 2)) s.wind = () => 17; });
  assert.deepEqual(s.states(), ['first accepted', 'evening accepted', 'worse accepted', 'morning accepted']);
  const mails = sent.slice(1); assert.equal(mails.length, 4); assert.equal(s.pushes.length, 0);
  assert.deepEqual(mails.map(m => WITHIN.test(m.TextBody)), [true, true, false, false]);
  for (const [i, row] of s.rows().entries()) { assert.equal(mails[i].To, PAT); assert.equal(mails[i].Metadata.about, row.id); assert.equal(row.email_id, mails[i].MessageID); assert.match(mails[i].TextBody, /skippercast\.com\/t\//); }
  assert.ok(Math.max(...s.runs.map(r => r.queries)) <= D1_QUERIES);
});

test('Postmark is busy at 6 pm and a warning comes at 6:20: the old "within" never leaves, and what leaves at 6:30 says the warning', async t => {
  const s = await world(t, pacific(FRI, 12)), {sent} = s.postmark; s.member();
  await s.run(pacific(FRI, 17, 45)); assert.deepEqual(s.states(), ['first accepted']);
  s.postmark.next('busy'); await s.tick(pacific(FRI, 18));
  assert.deepEqual(s.states(), ['first accepted', 'evening failed']); assert.equal(sent.length, 1);
  assert.deepEqual(s.rows('email').map(r => [r.state, r.kept]), [['sent', 0], ['failed', 0]], 'no words are kept for later');
  await s.tick(pacific(FRI, 18, 15)); assert.equal(sent.length, 1);
  s.set(pacific(FRI, 18, 20)); s.alerts = advisory();
  s.set(pacific(FRI, 18, 30)); await s.run(pacific(FRI, 21));
  const after = sent.slice(1); assert.equal(after.length, 1); assert.equal(s.rows().at(-1).at, pacific(FRI, 18, 30));
  assert.match(after[0].TextBody, /Small Craft Advisory/i); assert.doesNotMatch(after[0].TextBody, WITHIN);
});

test('what is answered to the trip message', async t => {
  await t.test('taken: accepted, with Postmark\'s id', async t => { const s = await world(t); s.member(); assert.deepEqual(await s.direct(REF), {status: 'accepted', id: s.postmark.sent[0].MessageID}); });
  for (const trouble of ['busy', 'bad request', 'inactive address']) await t.test(trouble + ': failed', async t => {
    const s = await world(t); s.member(); s.postmark.next(trouble); assert.deepEqual(await s.direct(REF), {status: 'failed'});
    assert.deepEqual(await s.direct(REF), {status: 'failed'}, 'and the same message is not tried again'); assert.equal(s.postmark.tries(), 1);
  });
  for (const trouble of ['taken, garbled', 'broken', 'lost, no answer']) await t.test(trouble + ': open', async t => {
    const s = await world(t); s.member(); s.postmark.next(trouble); assert.equal((await s.direct(REF)).status, 'open');
    assert.equal((await s.direct(REF)).status, 'open'); assert.equal(s.postmark.tries(), 1);
  });
  await t.test('no confirmed address of that account: failed, and nothing is called or stored', async t => {
    const s = await world(t); s.member('pat', null); s.member('bea', 'bea@example.com');
    s.sql.prepare('INSERT INTO email_links(id,email,user_id,expires_at) VALUES(?,?,?,?)').run('made-up', PAT, 'pat', s.now);
    assert.deepEqual(await s.direct(REF), {status: 'failed'}); assert.equal(s.calls, 0); assert.deepEqual(s.rows('email'), []);
  });
  await t.test('the address is the one he has when it is sent', async t => { const s = await world(t); s.member(); await s.direct(REF); s.to('new@example.com'); await s.direct(REF2); assert.deepEqual(s.postmark.sent.map(m => m.To), [PAT, 'new@example.com']); });
  for (const [what, sql] of [['changed', "UPDATE account_email SET email='new@example.com'"], ['deleted with its account', 'DELETE FROM account_email']]) await t.test(`the address is ${what} after it was read: nothing goes to the old one`, async t => {
    const s = await world(t); s.member(); const {DB} = s.env;
    s.env.DB = {...DB, batch: async list => { const done = await DB.batch(list); s.sql.exec(sql); return done; }};
    assert.deepEqual(await s.direct(REF), {status: 'failed'}); assert.equal(s.calls, 0); s.env.DB = DB;
    if (what === 'changed') { assert.equal((await s.direct(REF2)).status, 'accepted'); assert.deepEqual(s.postmark.sent.map(m => m.To), ['new@example.com']); }
  });
  await t.test('a database that fails: before Postmark is asked it is failed, after it open; its error goes nowhere', async t => {
    const s = await world(t); s.member(); const {DB} = s.env, broken = which => { s.env.DB = {...DB, prepare: q => { if (which.test(q)) throw Error(PAT); return DB.prepare(q); }}; };
    broken(/account_email/); assert.deepEqual(await s.direct(REF), {status: 'failed'}); assert.equal(s.calls, 0);
    broken(/^UPDATE email SET state = 'sent'/); assert.equal((await s.direct(REF2)).status, 'open'); assert.equal(s.postmark.sent.length, 1);
  });
  await t.test('a database that stood still for longer than there is time: nothing is handed over any more', async t => {
    const s = await world(t); s.member(); const {DB} = s.env;
    s.env.DB = {...DB, batch: async list => { const done = await DB.batch(list); s.set(s.now + 1600); return done; }};
    assert.deepEqual(await s.direct(REF), {status: 'failed'}); assert.equal(s.calls, 0);
    s.env.DB = DB; assert.equal((await s.direct(REF2)).status, 'accepted');
  });
});

test('the same message twice, and two at once, are one email', async t => {
  const s = await world(t); s.member();
  // Postmark's answer waits until the other call has had its own.
  let answer; const other = new Promise(go => { answer = go; }); s.onFetch = () => other;
  const both = [s.direct(REF), s.direct(REF)]; assert.equal((await Promise.race(both)).status, 'open'); answer(); s.onFetch = null;
  assert.deepEqual((await Promise.all(both)).map(one => one.status).sort(), ['accepted', 'open']); assert.equal(s.postmark.sent.length, 1);
  assert.equal((await s.direct(REF)).id, s.postmark.sent[0].MessageID); assert.equal(s.postmark.sent.length, 1);
  await s.direct(REF2); assert.equal(s.postmark.sent.length, 2);
  await t.test('a letter too: one for its key, whatever kind of letter has the same one', async () => {
    const letter = {key: 'made-up-key', kind: 'sign-in', to: PAT, subject: 'Made up', text: 'Made up.', html: '<p>Made up.</p>'}, sender = emailSender(s.env);
    await sender.send(letter); await sender.send(letter); assert.equal(s.postmark.sent.length, 3);
    await sender.send({...letter, kind: 'port-news'}); assert.equal(s.postmark.sent.length, 4);
    s.postmark.next('busy'); await assert.rejects(sender.send({...letter, key: 'another'}), error => !/@/.test(error.message));
  });
  await t.test('asked for twice, a link is two letters', async () => {
    for (let i = 0; i < 2; i++) assert.equal((await s.send('/api/email-link', {method: 'POST', body: {email: 'bea@example.com'}})).status, 202);
    assert.equal(s.postmark.sent.length, 6);
  });
});
test('the second call has a slow database while the first is with Postmark: it may have gone, so it is not failed', async t => {
  const s = await world(t); s.member(); const {DB} = s.env; let answer; const wait = new Promise(go => { answer = go; }), asked = new Promise(go => { s.onFetch = () => { go(); return wait; }; });
  const first = s.direct(REF); await asked;
  s.env.DB = {...DB, batch: async list => { const done = await DB.batch(list); s.set(s.now + 1600); return done; }};
  assert.equal((await s.direct(REF)).status, 'open'); answer(); assert.equal((await first).status, 'accepted'); assert.equal(s.postmark.sent.length, 1);
});
for (const weekend of [false, true]) test('more emails without an answer, and more bounces, than one run has queries for: every run is whole, and the next ones go on' + (weekend ? ' with the weekend stream' : ''), async t => {
  const s = await world(t);
  if (weekend) {
    const {SETTING} = await import('./helpers/weekend-world.mjs');
    s.env.WEEKEND_EMAIL = JSON.stringify(SETTING);
    s.env.REMOVALS = {put: async () => ({})};
    plugs.tellGraham = async () => {};
  }
  s.member(); await s.tick();
  const recovery = () => s.runs.filter(r => r.what === 'email').map(r => r.queries);
  assert.equal(recovery().length, 1);
  const [quiet] = recovery(), [first] = s.rows(), names = Object.keys(first);
  assert.equal(s.rows('email_sweep').length, weekend ? 2 : 1);
  const add = s.sql.prepare("INSERT INTO email(id,kind,bulk,about,address_hash,state,attempts,tried_at,due_at,sent_at,message_id) VALUES(?,?,0,?,?,?,1,?,?,?,?)"), before = s.now - HOUR;
  for (let i = 0; i < 45; i++) add.run('made-up-' + i, 'sign-in', null, 'made up', 'sending', before, before, null, null);
  // Emails of trip messages that came back, and Postmark's call about them never came: each is written down, and its message told.
  for (let i = 0; i < 25; i++) {
    const id = `gone-${i}`; s.sql.prepare(`INSERT INTO trip_message(${names}) VALUES(${names.map(() => '?')})`).run(...Object.values({...first, id, email: 'accepted', email_id: 'message-' + i}));
    add.run(id, 'trip', id, await hashAddress({hashKey: s.env.EMAIL_HASH_KEY}, `gone${i}@example.com`), 'sent', before, before, before, 'message-' + i); s.postmark.bounce({MessageID: 'message-' + i, MessageStream: 'outbound', To: `gone${i}@example.com`}, i % 2 ? 'SoftBounce' : 'HardBounce', s.now);
  }
  const left = () => s.rows('email').filter(r => r.state === 'sending' || r.problem && !r.reported_at).length + 25 - s.rows('email_bounce').length;
  let runs = 0; for (let was = left(); left(); runs++, was = left()) { assert.ok(runs < 30); await s.tick(s.now + 15 * MINUTE); assert.ok(left() < was || runs < 5, 'each run gets further'); }
  // Four a step (MOST in server/email.ts), and for each at most 2 calls to find out, 2 to write a bounce down and 3 to tell its message. Which ones are told is chance, so most runs of this test see less.
  // Three more are possible: for trip emails that had arrived after all (tellTaken, two), and for stopping what Postmark lists (stopListed).
  const peak = Math.max(...recovery());
  assert.equal(recovery().length, runs + 1);
  assert.ok(peak <= quiet + 4 * (2 + 2 + 3) && quiet + 4 * 7 + 3 <= D1_QUERIES, String(peak));
  assert.ok(s.runs.every(r => r.queries <= D1_QUERIES));
  assert.ok(!s.logs.some(l => l.includes('The email run failed')));
  t.diagnostic(`${runs} runs, ${peak} queries at most, ${quiet} with nothing to do, bound ${quiet + 4 * 7 + 3}`);
  assert.ok(s.rows().filter(r => r.id.startsWith('gone-')).every(r => r.email === 'failed')); assert.equal(s.rows('email_stop').length, 13);
});

for (const reason of ['absent', 'rejecting']) test(`email queue ${reason}: timer recovers two at a time without resending`, async t => {
  const s = await world(t), before = s.now - HOUR;
  const add = s.sql.prepare("INSERT INTO email(id,kind,bulk,address_hash,state,attempts,tried_at,due_at) VALUES(?,'sign-in',0,'made up','sending',1,?,?)");
  for (let i = 0; i < 4; i++) add.run('pending-' + i, before, before);
  const queue = s.env.TRIP_QUEUE;
  s.env.TRIP_QUEUE = reason === 'absent' ? undefined : {sendBatch: async list => {
    if (list[0]?.body.email) throw Error(PAT);
    await queue.sendBatch(list);
  }};
  for (const left of [2, 0]) {
    await s.tick(s.now + 15 * MINUTE);
    assert.equal(s.rows('email').filter(r => r.state === 'sending').length, left);
  }
  assert.ok(s.runs.every(r => r.what !== 'email' && r.queries <= D1_QUERIES));
  assert.equal(s.postmark.tries(), 0);
});

test('the queue is the first thing a new Worker runs: email is there too', async t => {
  const s = await world(t); s.member(); s.queued.push({owners: ['pat'], slot: 'made up'}); await s.deliver();
  assert.deepEqual(s.states(), ['first accepted']);
});
test('two checks of one trip at once send one email', async t => {
  const s = await world(t); s.member();
  await Promise.all([checkOwnerTrips(s.env, 'pat', s.now), checkOwnerTrips(s.env, 'pat', s.now)]); assert.equal(s.postmark.sent.length, 1);
});

test('the letter for another port goes by the same way, once for each time it was asked for', async t => {
  const s = await world(t, pacific(THU, 12)); s.env.TRIP_LIMITS_FROM = '2027-02-20T00:00:00-08:00';
  const ask = () => s.send('/api/port-news', {method: 'POST', body: {email: PAT, port: 'san-diego'}});
  assert.equal((await ask()).status, 202); s.set(s.now + MINUTE); assert.equal((await ask()).status, 202);
  assert.equal(s.postmark.sent.length, 2); const token = s.rows('port_news')[0].id;
  assert.ok(s.postmark.sent.every(m => m.TextBody.includes('/port-news/' + token) && !JSON.stringify(m.Metadata).includes(token)));
});

test('an email that comes back', async t => {
  await t.test('after our answer was written: the message counts as failed, and the other ways are tried', async t => {
    const s = await world(t); s.member(); await s.tick(); assert.deepEqual(s.states(), ['first accepted']);
    const event = s.postmark.bounce(s.postmark.sent[0], 'SoftBounce');
    const answer = await s.status(event); assert.equal(answer.status, 200); assert.deepEqual(await answer.json(), {result: 'taken'});
    assert.deepEqual(s.states(), ['first failed']);
    s.phone('pat'); await s.run(s.now + 30 * MINUTE); assert.deepEqual(s.states(), ['first failed', 'first accepted']); assert.equal(s.pushes.length, 1); assert.equal(s.rows().at(-1).push, 'accepted');
    assert.equal((await (await s.status(event)).json()).result, 'taken'); assert.deepEqual(s.states(), ['first failed', 'first accepted'], 'a repeat changes nothing');
  });
  await t.test('before our answer is written', async t => {
    const s = await world(t); s.member(); const {DB} = s.env; let done = false;
    s.env.DB = {...DB, async batch(list) {
      if (!done && list.some(q => q.query.startsWith("UPDATE email SET state = 'sent'"))) { done = true; assert.equal((await s.status(s.postmark.bounce(s.postmark.sent[0], 'SoftBounce'))).status, 200); }
      return DB.batch(list);
    }};
    await s.tick(); assert.ok(done); assert.deepEqual(s.states(), ['first failed']);
    assert.equal((await s.direct(s.rows()[0].id)).status, 'failed', 'and so it is when asked again');
  });
  await t.test('after an answer that nobody could read: our own number for it is enough', async t => {
    const s = await world(t); s.member(); s.postmark.next('taken, garbled'); await s.tick(); assert.deepEqual(s.states(), ['first open']); assert.equal(s.rows()[0].email_id, null);
    assert.equal((await s.status(s.postmark.bounce(s.postmark.sent[0], 'SoftBounce'))).status, 200); assert.deepEqual(s.states(), ['first failed']);
  });
  await t.test('it failed without an id of Postmark, and our own number has no letter in it', async t => {
    const s = await world(t); s.member(); s.postmark.next('lost, no answer'); await s.tick(); const [row] = s.rows(), own = '7'.repeat(64);
    s.sql.prepare("UPDATE email SET id=?,state='failed',problem='refused',message_id=NULL WHERE about=?").run(own, row.id);
    await s.tick(pacific(THU, 12, 15)); assert.equal(s.rows().find(r => r.id === row.id).email, 'failed'); assert.ok(s.rows('email').find(r => r.id === own).reported_at);
  });
  await t.test('eleven others wait to be told: this one is told at once all the same, within the calls of one run', async t => {
    const s = await world(t), {DB} = s.env; s.member(); await s.tick(); let used = 0;
    for (let i = 0; i < 11; i++) s.sql.prepare("INSERT INTO email(id,kind,bulk,about,address_hash,state,attempts,tried_at,due_at,sent_at,message_id,problem) VALUES(?,'trip',0,?,?,'sent',1,?,?,?,?,'SoftBounce')").run('waits-' + i, 'gone-' + i, 'made up', s.now, s.now, s.now, 'message-' + i);
    s.env.DB = {...DB, batch: list => { used++; return DB.batch(list); }, prepare: q => { const one = DB.prepare(q); for (const name of ['first', 'all', 'run']) { const call = one[name]; one[name] = function (...a) { used++; return call.apply(this, a); }; } return one; }};
    assert.equal((await s.status(s.postmark.bounce(s.postmark.sent[0], 'SoftBounce'))).status, 200); s.env.DB = DB;
    assert.equal(s.states()[0], 'first failed'); assert.ok(s.rows('email').every(r => r.reported_at)); assert.ok(used > 30 && used <= D1_QUERIES, String(used)); t.diagnostic(`${used} calls`);
  });
  await t.test('its call never came: the timer reads it', async t => {
    const s = await world(t); s.member(); await s.tick(); s.set(s.now + 5 * MINUTE); s.postmark.bounce(s.postmark.sent[0], 'SoftBounce');
    await s.tick(pacific(THU, 12, 15)); assert.equal(s.states()[0], 'first failed');
  });
  await t.test('its owner has deleted the account: nothing is left to tell, and it is not asked again', async t => {
    const s = await world(t); s.member(); await s.tick(); s.sql.exec('DELETE FROM trip_message');
    assert.equal((await s.status(s.postmark.bounce(s.postmark.sent[0], 'SoftBounce'))).status, 200); assert.ok(s.rows('email')[0].reported_at);
  });
  await t.test('only Postmark, with our password, is heard; an error of ours makes it call again', async t => {
    const s = await world(t); s.member(); await s.tick(); const event = s.postmark.bounce(s.postmark.sent[0]);
    assert.equal((await s.status(event, 'wrong')).status, 401); assert.equal((await s.status(event, null)).status, 401); assert.equal((await s.status(event, PASSWORD, '203.0.113.9')).status, 403);
    const {DB} = s.env; s.env.DB = {...DB, prepare() { throw Error(PAT); }}; assert.equal((await s.status(event)).status, 503); s.env.DB = DB;
    assert.deepEqual(s.states(), ['first accepted']); assert.deepEqual(s.rows('email_stop'), []);
    delete s.env.EMAIL_STATUS_PASSWORD; assert.equal((await s.status(event, '')).status, 404, 'without a password there is no such address');
  });
});

for (const type of ['HardBounce', 'SpamComplaint']) test(`after a ${type} nothing goes to that address any more, its owner reads so, and another one works`, async t => {
  const s = await world(t), {sent} = s.postmark;
  await s.send('/api/email-link', {method: 'POST', body: {email: PAT}}); await s.send(/\/sign-in\/[0-9a-f]{64}/.exec(sent[0].TextBody)[0], {method: 'POST', form: true});
  const {id} = (await s.send('/api/session')).data.user; s.trip(id, DAY, 6, 13, OWN); s.sql.exec('DELETE FROM subscriptions'); await s.tick();
  assert.equal(sent.length, 2); assert.equal((await s.send('/api/email-link')).data.stopped, undefined);
  await s.status(s.postmark.bounce(sent[1], type));
  assert.deepEqual((await s.send('/api/email-link')).data, {available: true, email: PAT, stopped: true});
  assert.equal((await s.send('/api/email-link', {method: 'POST', body: {email: 'Pat@Example.com'}})).status, 202, 'whoever asks is not told');
  await s.run(s.now + HOUR); assert.equal(sent.length, 2); assert.ok(s.states().every(one => one === 'first failed') && s.states().length > 1);
  await s.send('/api/email-link', {method: 'POST', body: {email: 'new@example.com', add: true}}); assert.equal(sent.length, 3);
  assert.equal((await s.send(/\/sign-in\/[0-9a-f]{64}/.exec(sent[2].TextBody)[0], {method: 'POST', form: true})).status, 303);
  assert.deepEqual((await s.send('/api/email-link')).data, {available: true, email: 'new@example.com'});
  await s.run(s.now + 30 * MINUTE); assert.equal(sent.at(-1).To, 'new@example.com'); assert.equal(s.states().at(-1), 'first accepted');
});

test('an address that came back can be written to again, if its owner asks and Postmark lets go of it', async t => {
  const again = s => s.send('/api/email-link/again', {method: 'POST', body: {}}), state = async s => (await s.send('/api/email-link')).data, link = s => s.send('/api/email-link', {method: 'POST', body: {email: PAT}});
  const stopped = async (t, type = 'HardBounce') => { const s = await world(t), {sent} = s.postmark; await link(s); await s.send(/\/sign-in\/[0-9a-f]{64}/.exec(sent[0].TextBody)[0], {method: 'POST', form: true}); s.event = s.postmark.bounce(sent[0], type); await s.status(s.event); assert.equal((await state(s)).stopped, true); await s.tick(); return s; };
  await t.test('a hard bounce: lifted, and stopped again by the next one only', async t => {
    const s = await stopped(t); assert.deepEqual((await again(s)).data, {result: 'lifted'}); assert.deepEqual(await state(s), {available: true, email: PAT}); assert.equal(s.postmark.suppressed.size, 0);
    // The bounce from before is read again, by its call and by the timer.
    await s.status(s.event); await s.tick(s.now + 15 * MINUTE); assert.equal((await state(s)).stopped, undefined);
    await link(s); assert.equal(s.postmark.sent.length, 2); await s.status(s.postmark.bounce(s.postmark.sent[1])); assert.equal((await state(s)).stopped, true); await link(s); assert.equal(s.postmark.sent.length, 2);
  });
  await t.test('a complaint: kept', async t => { const s = await stopped(t, 'SpamComplaint'); assert.deepEqual((await again(s)).data, {result: 'kept'}); assert.equal((await state(s)).stopped, true); await link(s); assert.equal(s.postmark.sent.length, 1); });
  await t.test('Postmark or the database says nothing: unclear, and nothing has changed', async t => {
    const s = await stopped(t), before = s.dump(); s.onFetch = async () => { throw Error(PAT); }; assert.deepEqual((await again(s)).data, {result: 'unclear'}); s.onFetch = null; assert.deepEqual(s.rows('email_stop'), JSON.parse(before).find(([name]) => name === 'email_stop')[1]); assert.equal((await state(s)).stopped, true);
  });
  await t.test('nothing stops it: nobody is asked', async t => { const s = await stopped(t); await again(s); const {calls} = s; assert.deepEqual((await again(s)).data, {result: 'lifted'}); assert.equal(s.calls, calls); });
  await t.test('three times a day', async t => { const s = await stopped(t, 'SpamComplaint'); for (const status of [200, 200, 200, 429]) assert.equal((await again(s)).status, status); s.set(s.now + 24 * HOUR); assert.equal((await again(s)).status, 200); });
  for (const [what, leave] of [['another address', "UPDATE account_email SET email='new@example.com'"], ['another account', "UPDATE account_email SET user_id='somebody else'"], ['deleted', 'DELETE FROM account_email']]) for (const when of ['before the call', 'during the call']) await t.test(`the address leaves his account ${when} (${what}): its stop stays, whoever has it now`, async t => {
    const s = await stopped(t), {DB} = s.env, {calls} = s, foreign = s.sql.prepare('PRAGMA foreign_keys').get().foreign_keys; let done = false; const go = () => { if (done) return; done = true; s.sql.exec(`PRAGMA foreign_keys=OFF; ${leave}; PRAGMA foreign_keys=${foreign}`); };
    if (when === 'during the call') s.onFetch = async () => { go(); };
    else s.env.DB = {...DB, prepare: q => { if (q.startsWith('SELECT 1 FROM email_stop')) go(); return DB.prepare(q); }};
    assert.equal((await again(s)).status, 404, `${what}, ${when}`); assert.ok(done); s.env.DB = DB; s.onFetch = null;
    assert.deepEqual(s.rows('email_stop').map(r => r.reason), ['HardBounce'], `${what}, ${when}`); if (when === 'before the call') assert.equal(s.calls, calls);
    await link(s); assert.equal(s.postmark.sent.length, 1, 'and nothing is sent there');
  });
  await t.test('the address goes to another account while we ask, and the database fails after the call: its stop stays', async t => {
    const s = await stopped(t), {DB} = s.env; let called = false, failed = 0; const fail = () => { failed++; throw Error('made up'); };
    s.env.DB = {...DB, batch: async list => called && list.some(q => q.query.includes('email_stop')) ? fail() : DB.batch(list), prepare: q => {
      const one = DB.prepare(q), run = one.run; if (q.startsWith('UPDATE email_stop')) one.run = async function () { return called ? fail() : run.call(this); }; return one;
    }};
    s.onFetch = async () => { called = true; s.sql.exec("PRAGMA foreign_keys=OFF; UPDATE account_email SET user_id='somebody else'"); };
    assert.deepEqual((await again(s)).data, {result: 'unclear'}); assert.equal(failed, 1); s.env.DB = DB; assert.deepEqual(s.rows('email_stop').map(r => r.reason), ['HardBounce']);
  });
  await t.test('its new owner has freed it himself meanwhile: that stays', async t => {
    const s = await stopped(t); s.onFetch = async () => { s.sql.exec("PRAGMA foreign_keys=OFF; UPDATE account_email SET user_id='somebody else'; UPDATE email_stop SET reason='lifted'"); };
    assert.equal((await again(s)).status, 404); assert.deepEqual(s.rows('email_stop').map(r => r.reason), ['lifted']);
  });
  await t.test('only for himself, from our own site, and only where email is on', async t => {
    const s = await stopped(t), {calls} = s; assert.equal((await s.send('/api/email-link/again', {method: 'POST', body: {}, headers: {Origin: 'https://example.com', 'Sec-Fetch-Site': 'cross-site'}})).status, 400);
    s.sql.exec('DELETE FROM sessions'); assert.equal((await again(s)).status, 401); assert.equal(s.calls, calls); assert.equal(s.rows('email_stop').length, 1);
    const off = await app.fetch(new Request(ORIGIN + '/api/email-link/again', {method: 'POST', headers: {Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json'}, body: '{}'}), {...s.env, EMAIL_NOTICE_LIVE: undefined}); assert.equal(off.status, 404);
  });
});

test('the account panel has the words for it in both languages', () => {
  for (const lang of ['en', 'es']) assert.ok(EMAIL_COPY[lang].panel.stopped(PAT).includes(PAT));
  assert.notEqual(EMAIL_COPY.en.panel.stopped(PAT), EMAIL_COPY.es.panel.stopped(PAT));
  for (const key of ['again', 'againAsking', 'againDone', 'againKept', 'againUnclear', 'againSignedOut', 'againGone', 'againMany']) { const [en, es] = ['en', 'es'].map(lang => { const words = EMAIL_COPY[lang].panel[key]; return typeof words === 'function' ? words(PAT) : words; }); assert.ok(en && es && en !== es, key); }
  assert.match(readFileSync(new URL('../dist/account.js', import.meta.url), 'utf8'), /mail\.stopped \? mail\.copy\.stopped\(mail\.email\)/);
});

test('no run and no page asks more of the database than the free plan allows, and everybody is told once', async t => {
  const people = Array.from({length: 8}, (_, i) => 'person-' + i), mailTo = who => who + '@example.com';
  const stopped = (s, who, n) => { for (let i = 0; i < n; i++) s.sql.prepare("INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at) VALUES(?,?,?,'stopped','We have stopped.',?)").run(`${who}-${i}`, `gone-${who}-${i}`, who, new Date(s.now).toISOString()); };
  const trips = (s, who, more) => { const [row] = s.rows('trips').filter(r => r.owner === who); for (let i = 0; i < more; i++) { const r = {...row, id: `${row.id}-${i}`, page_id: null}; s.sql.prepare(`INSERT INTO trips(${Object.keys(r)}) VALUES(${Object.keys(r).map(() => '?')})`).run(...Object.values(r)); } };
  /** The manual job, page by page, each with its database calls. */
  const job = async (s, held = false) => { const calls = []; let cursor = ''; do { let used = 0; const DB = {prepare: q => { used++; return s.env.DB.prepare(q); }, batch: list => { used -= list.length - 1; return s.env.DB.batch(list); }}, page = await checkTrips({...s.env, TRIP_QUEUE: undefined, DB}, cursor); calls.push(used); cursor = page.next_cursor; if (!held) assert.equal(page.held, 0); assert.ok(calls.length < 60); } while (cursor); return calls; };
  const told = (s, who, kind) => s.rows().filter(r => r.owner === who && r.kind === kind).map(r => r.email);
  await t.test('the manual job: eight people who stopped a watch, one of them five', async t => {
    const s = await world(t); people.forEach((who, i) => { s.member(who, mailTo(who)); stopped(s, who, i ? 1 : 5); }); s.sql.exec('DELETE FROM trips');
    const calls = await job(s); assert.ok(Math.max(...calls) <= D1_QUERIES - 3, String(calls)); t.diagnostic('calls by page: ' + calls);
    people.forEach((who, i) => assert.deepEqual(told(s, who, 'stopped'), Array(i ? 1 : 5).fill('accepted'), who)); assert.equal(s.postmark.sent.length, 12);
  });
  await t.test('the manual job: eight people with two trips each', async t => {
    const s = await world(t); for (const who of people) { s.member(who, mailTo(who)); trips(s, who, 1); }
    const calls = await job(s); assert.ok(Math.max(...calls) <= D1_QUERIES - 3, String(calls)); t.diagnostic('calls by page: ' + calls);
    for (const who of people) assert.deepEqual(told(s, who, 'first'), ['accepted', 'accepted'], who); assert.equal(s.postmark.sent.length, 16);
  });
  for (const [phones, again] of [[3, true], [8, false]]) await t.test(`the manual job: a free trip with ${phones} phones, and five old alerts that only one of them took`, async t => {
    const s = await world(t); s.member('ned', mailTo('ned')); plugs.memberOf = async () => null; const [trip] = s.rows('trips'), {endpoint, p256dh, auth} = (s.phone('ned'), s.rows('subscriptions')[0]), then = new Date(s.now - HOUR).toISOString();
    for (let i = 1; i < phones; i++) s.sql.prepare('INSERT INTO subscriptions(id,owner,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?,?)').run('phone-' + i, 'ned', endpoint + i, p256dh, auth, then);
    await job(s, true); for (let i = 0; i < 5; i++) {
      s.sql.prepare("INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at,status,delivered_at) VALUES(?,?,'ned','changed','Made up.',?,'delivered',?)").run('old-' + i, trip.id, then, then);
      for (let j = 1; j < phones; j++) s.sql.prepare("INSERT INTO delivery_receipts(id,event_id,subscription_id,status,attempt_at,http_status) VALUES(?,?,?,'failed',?,503)").run(await hash(`old-${i}:phone-${j}`), `old-${i}`, `phone-${j}`, then);
    }
    s.set(s.now + 15 * MINUTE); const before = s.rows('delivery_receipts').length, calls = await job(s, true); t.diagnostic('calls by page: ' + calls);
    // With many phones they don't fit: the page ends in time, and the one phone had them.
    assert.ok(Math.max(...calls) <= D1_QUERIES - 3, String(calls)); if (again) assert.ok(s.rows('delivery_receipts').length > before);
  });
  await t.test('the queue: four people in one message, each with three trips and a watch he stopped', async t => {
    const s = await world(t), four = people.slice(0, 4); for (const who of four) { s.member(who, mailTo(who)); trips(s, who, 2); stopped(s, who, 1); }
    await s.tick(); assert.ok(s.runs.every(r => r.queries <= D1_QUERIES), JSON.stringify(s.runs)); assert.ok(!s.logs.some(l => /Too many API requests|Trip check failed|failed/.test(l)), s.logs.join());
    for (const who of four) { assert.deepEqual(told(s, who, 'first'), Array(3).fill('accepted'), who); assert.deepEqual(told(s, who, 'stopped'), ['accepted'], who); } assert.equal(s.postmark.sent.length, 16);
  });
  await t.test('the queue: their evening messages were missed, so each of three trips brings an apology and the message', async t => {
    const s = await world(t, pacific(FRI, 20)), four = people.slice(0, 4); for (const who of four) { s.member(who, mailTo(who)); trips(s, who, 2); } s.sql.prepare('UPDATE trips SET created_at=?').run(new Date(pacific(THU, 9)).toISOString());
    await s.tick(); assert.ok(s.runs.every(r => r.queries <= D1_QUERIES), JSON.stringify(s.runs)); assert.ok(!s.logs.some(l => /Too many API requests|Trip check failed|failed/.test(l)), s.logs.join()); t.diagnostic('calls by run: ' + s.runs.map(r => r.queries));
    for (const who of four) assert.deepEqual(told(s, who, 'missed'), Array(3).fill('accepted'), who); assert.equal(s.postmark.sent.length, 24);
  });
});

test('Postmark says nothing, or says it late', async t => {
  await t.test('it took the email and never answered: given up within 12 seconds, found by the timer, and not sent again', async t => {
    const s = await world(t); s.member(); s.postmark.next('taken, no answer');
    const began = performance.now(); await s.tick(); const took = performance.now() - began; assert.ok(took > 9000 && took < 12000, String(took));
    assert.deepEqual(s.states(), ['first open']);
    s.set(pacific(THU, 12, 15)); await s.run(pacific(THU, 14));
    assert.deepEqual(s.states(), ['first accepted']); assert.equal(s.rows()[0].email_id, s.postmark.sent[0].MessageID); assert.equal(s.postmark.sent.length, 1);
  });
  await t.test('twenty others whose id no receipt would be taken with do not stand in its way', async t => {
    const s = await world(t); s.member(); s.postmark.next('taken, no answer'); await s.tick(); const [row] = s.rows(), before = s.now - MINUTE;
    const copy = s.sql.prepare(`INSERT INTO trip_message(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => '?')})`);
    for (let i = 0; i < 20; i++) {
      copy.run(...Object.values({...row, id: 'made-up-' + i, key: 'made-up-' + i}));
      s.sql.prepare("INSERT INTO email(id,kind,bulk,about,address_hash,state,attempts,tried_at,due_at,sent_at,message_id) VALUES(?,'trip',0,?,'made up','sent',1,?,?,?,?)").run(await idOf('trip:made-up-' + i), 'made-up-' + i, before, before, before, String(10000000 + i));
    }
    // The timer takes twenty in a run, and his check takes all of his: none stays open, whatever its id looks like.
    await s.tick(pacific(THU, 12, 15));
    assert.equal(s.rows().find(r => r.id === row.id).email, 'accepted'); assert.equal(s.rows().filter(r => r.email === 'open').length, 0);
  });
  await t.test('Postmark\'s yes was stored, the Worker stopped before the message had it, and the timer failed for three days', async t => {
    const s = await world(t); s.member(); await s.tick(); const [row] = s.rows(); assert.equal(row.email, 'accepted');
    s.sql.prepare("UPDATE trip_message SET email='open',email_id=NULL WHERE id=?").run(row.id); s.sql.exec('UPDATE trips SET enabled=0');
    await s.tick(pacific(THU, 12, 15) + 72 * HOUR); assert.equal(s.rows().find(r => r.id === row.id).email, 'accepted'); assert.equal(s.postmark.sent.length, 1);
  });
  await t.test('the trip is checked before the timer runs, or the timer had no room for it: no second email', async t => {
    const s = await world(t); s.member(); await s.tick(); const [row] = s.rows(), open = () => s.sql.prepare("UPDATE trip_message SET email='open',email_id=NULL,sending=NULL WHERE id=?").run(row.id);
    open(); s.set(s.now + 31 * MINUTE); await checkOwnerTrips(s.env, 'pat', s.now); assert.equal(s.postmark.sent.length, 1); assert.deepEqual(s.states(), ['first accepted']);
    // Our database fails just there: his trip is checked all the same.
    open(); const {DB} = s.env; s.env.DB = {...DB, prepare: q => { if (/^SELECT about AS ref/.test(q)) throw Error(PAT); return DB.prepare(q); }}; s.set(s.now + 31 * MINUTE);
    await checkOwnerTrips(s.env, 'pat', s.now); s.env.DB = DB; assert.equal(s.postmark.sent.length, 2); assert.ok(s.logs.some(line => /trip_message_settle_failed/.test(line)));
  });
  await t.test('sixty at once: all are settled in a few database calls, and his trip is still checked in that run', async t => {
    const s = await world(t); s.member(); await s.tick(); const [row] = s.rows(), before = s.now - MINUTE;
    const copy = s.sql.prepare(`INSERT INTO trip_message(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => '?')})`);
    for (let i = 0; i < 60; i++) {
      copy.run(...Object.values({...row, id: 'made-up-' + i, key: 'made-up-' + i, email: 'open', email_id: null, sending: null}));
      s.sql.prepare("INSERT INTO email(id,kind,bulk,about,address_hash,state,attempts,tried_at,due_at,sent_at,message_id) VALUES(?,'trip',0,?,'made up','sent',1,?,?,?,?)").run(await idOf('trip:made-up-' + i), 'made-up-' + i, before, before, before, `0000000a-0000-4000-8000-${String(i).padStart(12, '0')}`);
    }
    let calls = 0; const {DB} = s.env; s.env.DB = {...DB, prepare: q => { calls++; return DB.prepare(q); }, batch: list => { calls -= list.length - 1; return DB.batch(list); }}; s.set(s.now + 31 * MINUTE);
    const checked = await checkOwnerTrips(s.env, 'pat', s.now); s.env.DB = DB;
    assert.equal(checked.checked, 1); assert.ok(calls <= 14, String(calls)); assert.equal(s.postmark.sent.length, 1); assert.ok(!s.logs.some(line => /trip_message_settle_failed/.test(line)));
    for (const r of s.rows()) if (r.id.startsWith('made-up-')) assert.deepEqual([r.email, r.email_id], ['accepted', `0000000a-0000-4000-8000-${r.id.slice(8).padStart(12, '0')}`]);
  });
  await t.test('the same for "stopped watching", when the trip itself is gone', async t => {
    const s = await world(t); s.member(); await s.tick(); await stopWatching(s.env, s.sql.prepare('SELECT * FROM trips').get(), s.now);
    s.sql.exec('DELETE FROM trips'); await s.run(s.now + 15 * MINUTE); const row = s.rows().at(-1); assert.deepEqual([row.kind, row.email], ['stopped', 'accepted']);
    const sent = s.postmark.sent.length;
    s.sql.prepare("UPDATE trip_message SET email='open',email_id=NULL WHERE id=?").run(row.id); s.sql.exec("UPDATE alert_events SET status='pending' WHERE kind='stopped'");
    await s.run(s.now + HOUR); assert.equal(s.rows().find(r => r.id === row.id).email, 'accepted'); assert.equal(s.postmark.sent.length, sent);
  });
  await t.test('found only after three days: the message is told all the same', async t => {
    const s = await world(t); s.member(); s.postmark.next('taken, no answer'); await s.tick(); const [row] = s.rows();
    s.sql.exec('UPDATE trips SET enabled=0'); await s.tick(pacific(THU, 12, 15) + 72 * HOUR); assert.equal(s.rows().find(r => r.id === row.id).email, 'accepted');
  });
  await t.test('it never got it: open, and after half an hour it goes, as the schedule says', async t => {
    const s = await world(t); s.member(); s.postmark.next('lost, no answer'); await s.run(pacific(THU, 12, 30));
    assert.deepEqual(s.states(), ['first open', 'first accepted']); assert.equal(s.postmark.sent.length, 1);
    await s.run(pacific(THU, 14)); assert.equal(s.rows('email')[0].state, 'unknown'); assert.equal(s.states()[0], 'first open');
  });
  await t.test('a slow answer is an answer', async t => { const s = await world(t); s.member(); s.onFetch = () => new Promise(go => setTimeout(go, 400)); assert.equal((await s.direct(REF)).status, 'accepted'); });
});

test('off, in each of its parts: no sender, no address stored, and not one query more', async t => {
  // Five ticks with fleet checks, feed truth and bar reads, plus their trip consumers. Email is off.
  const TODAY = 55 + 23;
  const story = async (t, change) => {
    const s = await world(t, pacific(THU, 12), {on: false}); Object.assign(s.env, change(s.postmark.token)); s.member(); s.phone('pat');
    const {DB} = s.env; let n = 0; const count = one => { for (const name of ['first', 'all', 'run']) { const own = one[name]; one[name] = function (...a) { n++; return own.apply(this, a); }; } return one; };
    s.env.DB = {...DB, prepare: q => count(DB.prepare(q)), batch: list => { n++; return DB.batch(list); }};
    const before = s.dump();
    assert.equal(emailSender(s.env), null);
    const asked = await s.send('/api/email-link', {method: 'POST', body: {email: PAT}}); assert.equal(asked.status, 404); assert.equal(asked.data.available, false);
    assert.deepEqual((await s.send('/api/email-link')).data, {available: false}); assert.equal((await s.send('/api/session')).data.email_link, undefined); assert.equal(emailOf(s.env), null);
    assert.equal((await s.status({RecordType: 'Bounce'})).status, 404);
    assert.equal(s.dump(), before);
    await s.run(pacific(THU, 13)); assert.equal(emailOf(s.env), null); assert.equal(s.calls, 0); assert.deepEqual(s.rows('email'), []); assert.equal(s.rows()[0].email, null);
    assert.deepEqual(s.runs.map(r => r.queries), [15, 7, 10, 4, 10, 4, 10, 4, 10, 4]);
    return n;
  };
  let today; await t.test('no setting at all', async t => { today = await story(t, () => ({})); t.diagnostic('queries ' + today); assert.equal(today, TODAY); });
  const wrong = {EMAIL_NOTICE_LIVE: [undefined, '', 'false', 'TRUE', '1'], POSTMARK_SERVER_TOKEN: [undefined, '', 'short', 'with a space in the middle'], EMAIL_FROM: [undefined, '', 'SkipperCast', 'SkipperCast <trips@example.com>', 'a@example.com,b@example.com'],
    EMAIL_REPLY_TO: [undefined, '', 'nobody'], EMAIL_HASH_KEY: [undefined, '', 'short', 'made-up-link-key-'.repeat(3)], EMAIL_LINK_KEY: [undefined, '', 'short']};
  for (const [name, values] of Object.entries(wrong)) for (const value of values) await t.test(`${name}: ${JSON.stringify(value)}`, async t => {
    assert.equal(await story(t, token => ({...settingsOf(token), EMAIL_STATUS_PASSWORD: PASSWORD, [name]: value})), today);
  });
  for (const first of ['on', 'off']) await t.test(`two requests at once, one with the settings and one without: each has its own answer, the first is ${first}`, async t => {
    const s = await world(t), on = s.env, off = {...on, EMAIL_NOTICE_LIVE: 'false'}; s.member(); const {DB} = on; let other = true;
    // In the middle of the first one's work the other one runs from its start to its end.
    const between = {...DB, batch: async list => { if (other) { other = false; s.env = first === 'on' ? off : on; await s.send('/api/session'); await checkOwnerTrips({...s.env, DB}, 'nobody', s.now); s.env = first === 'on' ? on : off; } return DB.batch(list); }};
    await checkOwnerTrips({...(first === 'on' ? on : off), DB: between}, 'pat', s.now); assert.equal(other, false);
    assert.deepEqual(s.states(), first === 'on' ? ['first accepted'] : [], first); assert.equal(s.postmark.sent.length, first === 'on' ? 1 : 0);
  });
  await t.test('a sender that stands in the settings is none', async t => {
    const s = await world(t, pacific(THU, 12), {on: false}), mails = []; s.env.EMAIL_SENDER = {send: async mail => { mails.push(mail); }}; const before = s.dump();
    assert.equal((await s.send('/api/email-link', {method: 'POST', body: {email: PAT}})).status, 404); assert.deepEqual(mails, []); assert.equal(s.dump(), before);
  });
  await t.test('no setting of it is in the deploy files', () => {
    const root = new URL('../', import.meta.url), files = ['wrangler.jsonc', 'scripts/wrangler_config.mjs', ...readdirSync(new URL('.github/workflows', root)).map(f => '.github/workflows/' + f)];
    for (const file of files) assert.doesNotMatch(readFileSync(new URL(file, root), 'utf8'), /EMAIL_(NOTICE_LIVE|FROM|REPLY_TO|HASH_KEY|LINK_KEY|STATUS_PASSWORD)|POSTMARK/, file);
  });
});

test('our migration makes the tables of the module\'s own', () => {
  const made = files => {
    const sql = new DatabaseSync(':memory:'), [first, second] = files.map(file => readFileSync(new URL(file, import.meta.url), 'utf8')); sql.exec(first);
    // What stands there when the second one comes.
    sql.exec("INSERT INTO email(id,kind,bulk,address_hash,due_at) VALUES('a','trip',0,'x',1),('b','trip',1,'y',1); INSERT INTO email_bounce VALUES(7,'a','HardBounce',5),(8,'b','SpamComplaint',5); INSERT INTO email_stop(address_hash,scope,reason,at) VALUES('x','all','HardBounce',5); INSERT INTO email_sweep(stream,read_to) VALUES('outbound',1900000000000)"); sql.exec(second);
    const kept = ['email_stopped_by', 'email_stop', 'email_sweep'].map(name => sql.prepare(`SELECT * FROM ${name} ORDER BY 1`).all().map(r => ({...r})));
    const tables = ['email', 'email_bounce', 'email_sweep', 'email_stop', 'email_stopped_by', 'email_restore'], plain = rows => rows.map(r => ({...r}));
    const out = tables.map(name => [name, plain(sql.prepare(`SELECT name,type,dflt_value,pk FROM pragma_table_info('${name}') ORDER BY name`).all()), plain(sql.prepare(`SELECT "table","from","to" FROM pragma_foreign_key_list('${name}')`).all()),
      sql.prepare(`SELECT name,"unique" AS one,partial FROM pragma_index_list('${name}')`).all().map(i => `${i.one} ${i.partial} ${sql.prepare(`SELECT name FROM pragma_index_info('${i.name}') ORDER BY seqno`).all().map(c => c.name)}`).sort()]);
    assert.throws(() => sql.exec("INSERT INTO email_stop VALUES('a','other','b',1,0)"), /CHECK/); assert.throws(() => sql.exec('INSERT INTO email_restore VALUES(2,1,1,NULL)'), /CHECK/);
    sql.close(); return [out, kept];
  };
  // A key that is text says NOT NULL in ours: the module never leaves it out.
  assert.deepEqual(made(['../drizzle/0035_email.sql', '../drizzle/0047_email_lift.sql']), made(['../server/shared/email/0001_email.sql', '../server/shared/email/0002_lift.sql']));
});
