// K-09, sign in by email link and tick the terms first: the real Worker app on a memory database. Made-up people, example.com
// addresses and a made-up sender; nothing leaves the process.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, readdirSync} from 'node:fs';
import test from 'node:test';
import {SoftwareAuthenticator} from './fixtures/software-authenticator.mjs';
import {clock, HOUR, MINUTE} from './helpers/trip-clock.mjs';

const {app} = await import('../server/app.ts');
const {prune, checkTrip} = await import('../server/trips.ts');
const {plugs} = await import('../server/trip-plugs.ts');
const {tripPageLink} = await import('../server/trip-page.ts');
const {untilTicked} = await import('../server/terms.ts');
const {TRIP_TERMS} = await import('../web/trip-page-terms.ts');
const {EMAIL_COPY} = await import('../web/account-email-copy.ts');
const {LINK_COPY} = await import('../web/email-link-copy.ts');

const ORIGIN = 'https://skippercast.com', FRIDAY = Date.parse('2027-04-02T19:00:00Z'), DAY = '2027-04-03';
const COOKIE = '__Host-sc_session', sha = text => createHash('sha256').update(text).digest('hex');
const PAT = 'pat@example.com', WITHIN = /\bwithin (?:limits|saved|your numerical)|"(?:within|close)/i;
const tripBody = (extra = {}) => ({region: 'morro-bay', point: 'central', species: 'reef', date: DAY, start_hour: 6, end_hour: 13, wind_limit: 12, gust_limit: 18, sea_limit: 6, ...extra});
const text = body => body.replace(/<[^>]*>/g, ' ').replaceAll('&#39;', "'").replaceAll('&quot;', '"').replace(/\s+/g, ' ');

let people = 0;
function world(t, {sender = true, start = FRIDAY} = {}) {
  const s = clock(t, start);
  s.mails = [];
  s.env.IDENTITY_PROVIDER = 'skippercast';
  s.env.ASSETS = {fetch: async () => new Response('', {status: 404})};
  plugs.letters = null; t.after(() => { plugs.letters = null; });
  if (sender) plugs.letters = {send: async mail => { s.mails.push(mail); }};
  /** One browser: its own address and cookies. */
  s.browser = ({refuseCookies = false} = {}) => {
    const ip = `198.51.100.${++people % 250}`, jar = {};
    const send = async (path, {method = 'GET', body, headers = {}, type} = {}) => {
      const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
      const h = {'CF-Connecting-IP': ip, 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Version/17.0 Mobile Safari/604.1', ...(cookie ? {Cookie: cookie} : {}), ...(method === 'GET' || method === 'HEAD' ? {} : {Origin: ORIGIN}), ...(type ? {'Content-Type': type} : {}), ...headers};
      const response = await app.fetch(new Request(ORIGIN + path, {method, headers: h, body}), s.env);
      for (const set of response.headers.getSetCookie()) { const [, name, value] = /^([^=]+)=([^;]*)/.exec(set); if (refuseCookies) continue; if (value) jar[name] = value; else delete jar[name]; }
      const raw = await response.text();
      let data = null; try { data = JSON.parse(raw); } catch { /* a page */ }
      return {status: response.status, headers: response.headers, body: raw, data};
    };
    return {jar, ip, send,
      get: (path, headers) => send(path, {headers}),
      json: (path, body, method = 'POST') => send(path, {method, body: JSON.stringify(body), type: 'application/json'}),
      form: (path, fields = {}, headers = {'Sec-Fetch-Site': 'same-origin', Origin: 'null'}) => send(path, {method: 'POST', body: new URLSearchParams(fields).toString(), type: 'application/x-www-form-urlencoded', headers})};
  };
  s.all = table => s.sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({...row}));
  s.dump = () => JSON.stringify(s.sql.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(({name}) => [name, s.all(`"${name}"`)]));
  /** Asks for a link and returns its path. */
  s.link = async (b, email = PAT, extra = {}) => {
    const before = s.mails.length, answer = await b.json('/api/email-link', {email, ...extra});
    assert.equal(answer.status, 202, answer.body);
    assert.equal(s.mails.length, before + 1);
    return pathOf(s.mails.at(-1));
  };
  /** A made-up person who came by email, signed in. */
  s.joined = async (email = PAT) => { const b = s.browser(); const done = await b.form(await s.link(b, email)); assert.equal(done.status, 303, done.body); b.id = (await b.get('/api/session')).data.user.id; return b; };
  /** A made-up person with a passkey, signed in. */
  s.skipper = async (name = 'Skipper') => {
    const b = s.browser(); b.auth = new SoftwareAuthenticator();
    const options = (await b.json('/api/auth/register/options', {display_name: name})).data;
    const made = await b.json('/api/auth/register/verify', {response: await b.auth.create(options, ORIGIN), display_name: name});
    assert.equal(made.status, 201, made.body);
    b.id = made.data.user.id;
    b.passkey = async () => { const o = (await b.json('/api/auth/login/options', {})).data; return b.json('/api/auth/login/verify', {response: await b.auth.get(o, ORIGIN)}); };
    return b;
  };
  s.minutes = n => s.set(s.now + n * MINUTE);
  return s;
}
const pathOf = mail => { const found = /https:\/\/skippercast\.com(\/sign-in\/[0-9a-f]{64}(?:\?lang=es)?)/.exec(mail.text); assert.ok(found, mail.text); assert.ok(mail.html.includes(found[1])); return found[1]; };
const tick = (b, lang = 'en') => b.json('/api/terms', {version: TRIP_TERMS.version, lang});
const bare = headers => JSON.stringify([...headers].filter(([name]) => !['x-request-id', 'set-cookie'].includes(name)));

test('An existing passkey account must tick the terms before "within" shows or a trip is saved; the box, the terms version and the time are stored', async t => {
  const s = world(t), b = await s.skipper();
  // A trip from before the terms, watched and found within its limits.
  s.trip(b.id, DAY, 6, 13);
  await s.tick();
  assert.match(s.said(b.id)[0].message, /^within limits\. Window/m, 'what is stored is what was found');
  const page = `/t/${(await tripPageLink(s.env, 'trip-' + b.id)).split('/t/')[1]}`;

  const before = await b.get('/api/trips');
  assert.equal(before.status, 200);
  assert.doesNotMatch(before.body, WITHIN);
  assert.equal(before.data.terms_needed, TRIP_TERMS.version);
  assert.match(before.data.events[0].message, /Tick the terms/);
  assert.doesNotMatch((await b.get(page)).body, /WITHIN/);
  const refused = await b.json('/api/trips', tripBody());
  assert.equal(refused.status, 428, refused.body);
  assert.equal(s.all('trips').length, 1, 'nothing was saved');
  assert.deepEqual(s.all('terms_acceptance'), []);

  s.minutes(5);
  assert.equal((await tick(b)).status, 201);
  const [row, ...more] = s.all('terms_acceptance');
  assert.deepEqual(more, []);
  assert.deepEqual([row.account, row.version, row.words, row.language, row.accepted_at, row.closed_at],
    [b.id, TRIP_TERMS.version, TRIP_TERMS.en.box, 'en', new Date(s.now).toISOString(), null]);

  const after = await b.get('/api/trips');
  assert.match(after.data.events[0].message, /^within limits\. Window/m);
  assert.ok(!('terms_needed' in after.data));
  assert.match((await b.get(page)).body, /WITHIN your limits all trip/);
  assert.equal((await b.json('/api/trips', tripBody())).status, 201);
  // A second tick keeps the first one's time.
  s.minutes(5);
  assert.equal((await tick(b, 'es')).status, 201);
  assert.deepEqual(s.all('terms_acceptance'), [row]);
});

test('A link used twice or after 15 minutes is refused, and nobody can tell from any answer whether an address has an account', async t => {
  const s = world(t), b = s.browser(), path = await s.link(b);
  // Only the hash is stored.
  const token = path.split('/').at(-1);
  assert.deepEqual(s.all('email_links').map(r => [r.id, r.email, r.user_id, r.expires_at]), [[sha(token), PAT, null, s.now / 1000 + 900]]);
  assert.ok(!s.dump().includes(token));
  assert.equal((await b.form(path)).status, 303);
  assert.equal((await b.get('/api/session')).data.signedIn, true);
  const other = s.browser(), twice = await other.form(path);
  assert.equal(twice.status, 404);
  assert.deepEqual(other.jar, {});

  s.minutes(16);
  const late = await s.link(other); s.set(s.now + 15 * MINUTE - 1000);
  assert.equal((await other.get(late)).status, 200, 'a second before the 15 minutes are over');
  s.set(s.now + 1000);
  const tooLate = await other.form(late);
  assert.equal(tooLate.status, 404);
  assert.deepEqual(other.jar, {});
  assert.equal(tooLate.body, twice.body, 'used and late read the same');
  assert.equal((await other.get(late)).body, twice.body);

  // Known (has an account) and unknown, asked by two new browsers: the same answer, and the same work in the database.
  const asked = [];
  for (const email of [PAT, 'nobody@example.com']) {
    const queries = [], prepare = s.env.DB.prepare;
    s.env.DB.prepare = q => { queries.push(q); return prepare.call(s.env.DB, q); };
    const answer = await s.browser().json('/api/email-link', {email});
    s.env.DB.prepare = prepare;
    asked.push([answer.status, answer.body, bare(answer.headers), queries]);
  }
  assert.deepEqual(asked[0], asked[1]);
  const [known, unknown] = s.mails.slice(-2).map(m => JSON.stringify([m.subject, m.text, m.html]).replaceAll(/[0-9a-f]{64}/g, 'TOKEN'));
  assert.equal(known, unknown, 'the letter is the same too');
  // Whether anyone asked lately doesn't show either: past the address's own limit the answer stays the same and nothing is sent.
  for (const email of [PAT, 'nobody@example.com']) {
    const answers = new Set(), before = s.mails.length;
    for (let i = 0; i < 4; i++) { const a = await s.browser().json('/api/email-link', {email}); answers.add(a.status + a.body + bare(a.headers)); }
    assert.equal(answers.size, 1); assert.equal([...answers][0], asked[0].slice(0, 3).join(''));
    assert.equal(s.mails.length, before + 2, 'three letters in 15 minutes');
  }
  // However often a stranger asked, the owner of the address gets a letter a quarter of an hour later.
  s.minutes(15);
  await s.link(s.browser());
  // Nor does the counter keep a hash of the address for long.
  await prune(s.env, s.now + 32 * MINUTE);
  assert.deepEqual(s.all('request_limits'), []);
});

test('a GET, a HEAD and a preview bot on the link change nothing and use nothing up', async t => {
  const s = world(t), path = await s.link(s.browser()), before = s.dump();
  for (const [method, agent] of [['GET', 'Mozilla/5.0'], ['HEAD', 'Mozilla/5.0'], ['GET', 'facebookexternalhit/1.1'], ['GET', 'Mozilla/5.0 (Windows NT 10.0) SafeLinks']]) {
    const b = s.browser(), seen = await b.send(path, {method, headers: {'User-Agent': agent, Purpose: 'prefetch'}});
    assert.equal(seen.status, 200);
    assert.deepEqual(b.jar, {});
    assert.equal(seen.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(seen.headers.get('Referrer-Policy'), 'no-referrer');
    assert.equal(seen.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(seen.headers.get('ETag'), null);
    assert.ok(!(seen.body + JSON.stringify([...seen.headers])).includes(PAT), 'the whole address is not on the page');
    if (method === 'GET') assert.match(seen.body, /<form method="post"/);
    assert.doesNotMatch(seen.body, /<script/i);
  }
  assert.equal(s.dump(), before);
  // A form on another site can't press the button for somebody.
  const b = s.browser();
  for (const headers of [{'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.example'}, {Origin: 'https://evil.example'}, {Origin: 'null'}]) assert.equal((await b.form(path, {}, headers)).status, 403);
  assert.deepEqual(b.jar, {});
  assert.equal(s.dump(), before);
  assert.equal((await b.form(path)).status, 303, 'and it still works');
});

test('a new address makes one new account, with the same session a passkey gives', async t => {
  const s = world(t), path = await s.link(s.browser(), '  Pat@Example.COM '), b = s.browser();   // opened in another browser, as Facebook's app does
  const done = await b.form(path);
  assert.deepEqual([done.status, done.headers.get('Location')], [303, '/sign-in/done']);
  assert.match(done.headers.get('Set-Cookie'), new RegExp(`^${COOKIE}=[\\w-]{43}; Max-Age=2592000; Path=/; Secure; HttpOnly; SameSite=Lax$`));
  assert.match(text((await b.get('/sign-in/done')).body), new RegExp(LINK_COPY.en.done.title.replace('?', '\\?')));
  const session = (await b.get('/api/session')).data;
  assert.equal(session.signedIn, true); assert.match(session.user.id, /^[\w-]{22}$/);
  assert.deepEqual(s.all('account_email').map(r => [r.user_id, r.email]), [[session.user.id, PAT]]);
  const [row] = s.all('sessions');
  assert.deepEqual([row.id, row.user_id, row.expires_at], [sha(b.jar[COOKIE]), session.user.id, s.now / 1000 + 30 * 86400]);
  // The same person again: the same account, and this browser's old session ends.
  assert.equal((await b.form(await s.link(b))).status, 303);
  assert.equal((await b.get('/api/session')).data.user.id, session.user.id);
  assert.equal(s.all('users').length, 1); assert.equal(s.all('sessions').length, 1);
  // It can take a passkey like any other account.
  const auth = new SoftwareAuthenticator(), options = (await b.json('/api/auth/passkeys/options', {})).data;
  assert.equal((await b.json('/api/auth/passkeys', {response: await auth.create(options, ORIGIN)})).status, 201);
});

test('changed by one character, two links open at once, and two taps at the same time', async t => {
  const s = world(t), b = s.browser(), first = await s.link(b), second = await s.link(b);
  const last = first.at(-1), changed = first.slice(0, -1) + (last === '0' ? '1' : '0');
  const dead = await b.form(changed);
  assert.equal(dead.status, 404);
  for (const path of ['/sign-in/' + 'a'.repeat(63), '/sign-in/' + 'A'.repeat(64), '/sign-in/x']) assert.equal((await b.get(path)).body, dead.body);
  // Two browsers tap the two links at the same moment: one account.
  const [x, y] = [s.browser(), s.browser()];
  const taps = await Promise.all([x.form(first), y.form(second)]);
  assert.ok(taps.some(r => r.status === 303));
  assert.equal(s.all('users').length, 1); assert.equal(s.all('account_email').length, 1);
  // The same link twice at once signs in once.
  s.minutes(16);
  const third = await s.link(b), fourth = await s.link(b), pair = await Promise.all([s.browser().form(third), s.browser().form(third)]);
  assert.deepEqual(pair.map(r => r.status).sort(), [303, 404]);
  assert.equal((await b.form(fourth)).status, 303, 'the other link stays good for its 15 minutes: past the limit it may be the only one its owner can get'); assert.equal(s.all('users').length, 1);
  assert.deepEqual(s.all('email_links'), []);
});

test('without a sender the endpoint says so and stores no address, and that is how the site is deployed', async t => {
  const s = world(t, {sender: false}), before = s.dump();
  for (const value of [undefined, null, 'postmark', {}, {send: 'yes'}]) {
    s.env.EMAIL_SENDER = value;
    const b = s.browser(), answer = await b.json('/api/email-link', {email: PAT});
    assert.equal(answer.status, 404); assert.equal(answer.data.available, false); assert.match(answer.data.error, /not available/);
    assert.deepEqual((await b.get('/api/email-link')).data, {available: false});
  }
  assert.equal(s.dump(), before, 'not a row, not even a counter');
  assert.ok(!s.logs.join().includes(PAT));
  const root = new URL('../', import.meta.url), files = ['wrangler.jsonc', 'scripts/wrangler_config.mjs', ...readdirSync(new URL('.github/workflows', root)).map(f => '.github/workflows/' + f)];
  for (const file of files) assert.doesNotMatch(readFileSync(new URL(file, root), 'utf8'), /EMAIL_SENDER/, `${file}: a sender may only come with the privacy notice (S-06)`);
  // Accounts off: no email sign-in either.
  plugs.letters = {send: async () => {}}; s.env.IDENTITY_PROVIDER = 'none';
  assert.equal((await s.browser().json('/api/email-link', {email: PAT})).status, 404);
  assert.equal(s.dump(), before);
});

test('bad addresses, other origins and a caller who asks too often are refused; nothing goes to a log', async t => {
  const s = world(t), b = s.browser();
  for (const email of [undefined, 7, '', 'pat', 'pat@', '@example.com', 'pat@example', 'pat@example.com\r\nBcc: x@example.com', 'a b@example.com', 'pat@example.com,x@example.com', '\u212Aim@example.com', 'x'.repeat(250) + '@example.com']) {
    const answer = await s.browser().json('/api/email-link', {email});
    assert.equal(answer.status, 400, String(email));
    if (typeof email === 'string' && email) assert.ok(!answer.body.includes(email));
  }
  assert.equal((await b.send('/api/email-link', {method: 'POST', body: JSON.stringify({email: PAT}), type: 'application/json', headers: {Origin: 'https://evil.example'}})).status, 400);
  // A host that isn't ours can't put itself in the letter.
  const foreign = await app.fetch(new Request('https://skippercast.example/api/email-link', {method: 'POST', headers: {Origin: ORIGIN, 'Content-Type': 'application/json'}, body: JSON.stringify({email: PAT})}), s.env);
  assert.equal(foreign.status, 400);
  assert.equal(s.mails.length, 0);
  const statuses = [];
  for (let i = 0; i < 12; i++) statuses.push((await b.json('/api/email-link', {email: `p${i}@example.com`})).status);
  assert.ok(statuses.includes(429)); assert.equal(statuses[0], 202); assert.equal(statuses.at(-1), 429);

  // The sender fails with the address in its error, and the database with the token in its own: neither is repeated.
  plugs.letters = {send: async mail => { throw Error(`550 ${mail.to} ${mail.text}`); }};
  const c = s.browser(), failed = await c.json('/api/email-link', {email: PAT});
  assert.deepEqual([failed.status, failed.data], [202, {sent: true}], 'a refused address can not be told from another');
  plugs.letters = {send: async mail => { s.mails.push(mail); }};
  const path = await s.link(c), prepare = s.env.DB.prepare;
  s.env.DB.prepare = q => { if (/email_links/.test(q)) throw Error(`${PAT} ${path}`); return prepare.call(s.env.DB, q); };
  const broken = [await c.get(path), await c.form(path), await c.json('/api/email-link', {email: PAT})];
  s.env.DB.prepare = prepare;
  assert.deepEqual(broken.map(r => r.status), [503, 503, 503]);
  const token = path.split('/').at(-1), said = s.logs.join('\n') + broken.map(r => r.body + JSON.stringify([...r.headers])).join('\n');
  assert.ok(s.logs.length >= 4, 'the failures are logged');
  for (const secret of [PAT, token, sha(token), 'example.com']) assert.ok(!said.includes(secret), secret);
});

test('an account with a passkey adds an address, and it counts only after its link was used', async t => {
  const s = world(t), b = await s.skipper();
  assert.deepEqual((await b.get('/api/email-link')).data, {available: true, email: null});
  assert.deepEqual((await s.browser().get('/api/email-link')).data, {available: true});
  assert.equal((await s.browser().json('/api/email-link', {email: PAT, add: true})).status, 401);
  const path = await s.link(b, PAT, {add: true});
  assert.deepEqual(s.all('account_email'), [], 'not before the link was used');
  assert.equal((await b.get('/api/email-link')).data.email, null);
  // In a browser that isn't signed in to that account, the link adds nothing, signs nobody in and stays good.
  const elsewhere = s.browser(), stranger = await s.skipper('Stranger');
  for (const x of [elsewhere, stranger]) {
    assert.match(text((await x.get(path)).body), /signed in to SkipperCast/);
    assert.doesNotMatch((await x.get(path)).body, /<form/);
    assert.equal((await x.form(path)).status, 403);
  }
  assert.deepEqual(elsewhere.jar, {});
  assert.deepEqual(s.all('account_email'), []);
  const added = await b.form(path);
  assert.deepEqual([added.status, added.headers.get('Location')], [303, '/sign-in/done?added=1']);
  assert.match(text((await b.get('/sign-in/done?added=1')).body), /address is added/i);
  assert.deepEqual((await b.get('/api/email-link')).data, {available: true, email: PAT});
  // From now on both ways lead to one account.
  const phone = s.browser();
  await phone.form(await s.link(phone));
  assert.equal((await phone.get('/api/session')).data.user.id, b.id);
  assert.equal((await b.passkey()).data.user.id, b.id);
  // Another address takes the place of the first one.
  await b.form(await s.link(b, 'new@example.com', {add: true}));
  assert.deepEqual(s.all('account_email').map(r => [r.user_id, r.email]), [[b.id, 'new@example.com']]);
});

test('an address another account has is never moved, joined or given away', async t => {
  const s = world(t), pat = await s.joined(), b = await s.skipper();
  s.minutes(16);
  const asked = await b.json('/api/email-link', {email: PAT, add: true}), free = await b.json('/api/email-link', {email: 'free@example.com', add: true});
  assert.deepEqual([asked.status, asked.body, bare(asked.headers)], [free.status, free.body, bare(free.headers)]);
  const [taken, open] = s.mails.slice(-2);
  assert.equal(JSON.stringify([taken.subject, taken.text]).replaceAll(/[0-9a-f]{64}/g, ''), JSON.stringify([open.subject, open.text]).replaceAll(/[0-9a-f]{64}/g, ''));
  const page = path => b.get(path).then(r => r.body.replaceAll(/[0-9a-f]{64}/g, '').replaceAll('p…', 'x…').replaceAll('f…', 'x…'));
  assert.equal(await page(pathOf(taken)), await page(pathOf(open)));
  const refused = await b.form(pathOf(taken)), dead = await b.form('/sign-in/' + '0'.repeat(64));
  assert.deepEqual([refused.status, refused.body], [404, dead.body], 'it reads like any link that no longer works');
  assert.deepEqual(s.all('account_email').map(r => [r.user_id, r.email]), [[pat.id, PAT]]);
  assert.equal(s.all('users').length, 2);
  assert.equal((await b.get('/api/session')).data.user.id, b.id, 'still in their own account');
});

test('a sign-in link from before an account took the address no longer opens that account', async t => {
  const s = world(t), b = await s.skipper(), stranger = s.browser(), old = await s.link(stranger);
  assert.equal((await b.form(await s.link(b, PAT, {add: true}))).status, 303);
  assert.equal((await stranger.get(old)).status, 404); assert.equal((await stranger.form(old)).status, 404); assert.equal(stranger.jar[COOKIE], undefined);
  assert.deepEqual(s.all('email_links'), []);
  // A link asked for after that signs in to it: whoever has the mailbox has the account.
  assert.equal((await stranger.form(await s.link(stranger))).status, 303); assert.equal((await stranger.get('/api/session')).data.user.id, b.id);
});

test('a stranger who adds an address to his own account again and again uses up none of its owner\'s sign-in letters', async t => {
  const s = world(t), owner = await s.joined(), stranger = await s.skipper('Stranger'), phone = s.browser();
  for (let i = 0; i < 5; i++) assert.equal((await stranger.json('/api/email-link', {email: PAT, add: true})).status, 202);
  assert.equal(s.mails.length, 1 + 3, 'three of them at most');
  assert.equal((await phone.form(await s.link(phone))).status, 303); assert.equal((await phone.get('/api/session')).data.user.id, owner.id);
});

test('using a link and finding its account is one transaction: nothing can come in between', async t => {
  const s = world(t), b = s.browser(), path = await s.link(b), DB = s.env.DB, seen = [];
  s.env.DB = {prepare: q => { if (/email_links|account_email/.test(q)) seen.push(q); return DB.prepare(q); }, batch: list => { seen.push(list.length); return DB.batch(list); }};
  const {signInByLink} = await import('../server/email-sign-in.ts');
  assert.ok(await signInByLink(s.env, path.split('/').at(-1))); assert.equal(seen.filter(x => typeof x === 'number').length, 1); assert.equal(typeof seen.at(-1), 'number', 'and nothing is read after it');
  assert.equal(await signInByLink(s.env, path.split('/').at(-1)), null);
});

test('a request to add an address that ends after the account is gone stores no address and sends nothing', async t => {
  const s = world(t), {makeLink} = await import('../server/email-sign-in.ts');
  assert.equal(await makeLink(s.env, PAT, 'made-up-and-gone', ORIGIN, 'en'), null);
  assert.deepEqual(s.all('email_links'), []);
});

test('a redirect to the one host keeps no copy of a link anywhere', async () => {
  const {canonicalRedirect} = await import('../server/middleware/canonical.ts'), to = path => canonicalRedirect(new URL('https://www.skippercast.com' + path));
  const link = to('/sign-in/' + 'a'.repeat(64)); assert.deepEqual([link.status, link.headers.get('Location'), link.headers.get('Cache-Control')], [301, ORIGIN + '/sign-in/' + 'a'.repeat(64), 'private, no-store']);
  assert.equal(to('/map').headers.get('Cache-Control'), 'public, max-age=3600');
});

test('storage refused in the browser: the page says so instead of "signed in"', async t => {
  const s = world(t), b = s.browser({refuseCookies: true}), done = await b.form(await s.link(b));
  assert.equal(done.status, 303);
  const page = text((await b.get('/sign-in/done')).body);
  assert.match(page, new RegExp(LINK_COPY.en.noCookie.title));
  assert.ok(!page.includes(LINK_COPY.en.done.title));
  // In Spanish end to end.
  const es = s.browser(), path = await s.link(es, 'es@example.com', {lang: 'es'});
  assert.match(path, /\?lang=es$/); assert.equal(s.mails.at(-1).subject, LINK_COPY.es.mail.subject);
  assert.match((await es.get(path)).body, /<html lang="es">/);
  assert.equal((await es.form(path)).headers.get('Location'), '/sign-in/done?lang=es');
  assert.match(text((await es.get('/sign-in/done?lang=es')).body), new RegExp(LINK_COPY.es.done.title));
});

test('the terms are asked on every way to save a trip, of a session from before them, and again when the version changes', async t => {
  const s = world(t), b = await s.skipper();
  s.trip(b.id, DAY, 6, 13);
  const id = 'trip-' + b.id, saved = () => JSON.stringify(s.all('trips')), before = saved();
  assert.equal((await b.json('/api/trips', tripBody())).status, 428);
  assert.equal((await b.json('/api/trips', {id, status: 'done'}, 'PATCH')).status, 428);
  assert.equal(saved(), before);
  // A made-up earlier version is not a tick on this one; a version we don't know is refused.
  s.sql.prepare('INSERT INTO terms_acceptance(id,account,version,words,language,accepted_at) VALUES(?,?,?,?,?,?)').run('old', b.id, 'stand-in-0', 'Old words.', 'en', '2027-01-01T00:00:00.000Z');
  assert.equal((await b.json('/api/trips', tripBody())).status, 428);
  assert.equal((await b.get('/api/terms')).data.accepted, false);
  for (const version of ['stand-in-0', undefined, 1]) assert.equal((await b.json('/api/terms', {version})).status, 409);
  assert.equal(s.all('terms_acceptance').length, 1);
  assert.equal((await tick(b)).status, 201);
  assert.deepEqual(s.all('terms_acceptance').map(r => r.version), ['stand-in-0', TRIP_TERMS.version], 'the earlier tick is kept');
  assert.equal((await b.json('/api/trips', {id, status: 'done'}, 'PATCH')).status, 200);
  // Somebody else's tick is not theirs, and nobody ticks without an account.
  const other = await s.skipper('Other');
  assert.equal((await other.json('/api/trips', tripBody())).status, 428);
  assert.equal((await tick(s.browser())).status, 401);
  // Deleting a trip needs no tick.
  s.trip(other.id, DAY, 6, 13);
  assert.equal((await other.json('/api/trips', {id: 'trip-' + other.id}, 'DELETE')).status, 200);
});

test('on the trip page someone signed in ticks for the account; signed out the tick stays on the device', async t => {
  const s = world(t), b = await s.skipper();
  s.trip(b.id, DAY, 6, 13); await s.tick();
  const page = `/t/${(await tripPageLink(s.env, 'trip-' + b.id)).split('/t/')[1]}`;
  // The device was ticked by whoever used it signed out: an account has its own.
  b.jar['__Host-sc_terms'] = TRIP_TERMS.version;
  assert.doesNotMatch((await b.get(page)).body, /WITHIN/);
  const unticked = await b.form(page + '/terms');
  assert.match(unticked.headers.get('Location'), /tick=1/); assert.deepEqual(s.all('terms_acceptance'), []);
  const ticked = await b.form(page + '/terms?lang=es', {terms: TRIP_TERMS.version});
  assert.equal(ticked.status, 303);
  assert.deepEqual(s.all('terms_acceptance').map(r => [r.account, r.words, r.language]), [[b.id, TRIP_TERMS.es.box, 'es']]);
  assert.match((await b.get(page)).body, /WITHIN your limits/);
  assert.ok(!('terms_needed' in (await b.get('/api/trips')).data), 'one tick for the page and the app');
  const crew = s.browser();
  assert.doesNotMatch((await crew.get(page)).body, /WITHIN/);
  await crew.form(page + '/terms', {terms: TRIP_TERMS.version});
  assert.equal(crew.jar['__Host-sc_terms'], TRIP_TERMS.version);
  assert.match((await crew.get(page)).body, /WITHIN your limits/);
  assert.equal(s.all('terms_acceptance').length, 1, 'nobody without an account is stored');
});

test('a trip saved before is still watched without the tick: warnings, "could not check" and "above" go out whole, "within" does not', async t => {
  const s = world(t), b = await s.skipper(), bodies = [];
  s.trip(b.id, DAY, 6, 13);
  await s.tick();
  assert.equal(s.pushes.length, 1, 'the message still goes');
  s.alerts.PZZ645 = [{properties: {status: 'Actual', messageType: 'Alert', event: 'Gale Warning', geocode: {UGC: ['PZZ645']}, onset: new Date(s.now).toISOString(), effective: new Date(s.now).toISOString(), ends: new Date(s.now + 48 * HOUR).toISOString(), expires: new Date(s.now + 48 * HOUR).toISOString()}}];
  await s.tick(s.now + 15 * MINUTE);
  s.readable = false; s.alerts = {};
  await s.tick(s.now + 6 * HOUR);
  assert.ok(s.pushes.length >= 2);
  const said = s.said(b.id).map(e => e.message), shown = (await b.get('/api/trips')).data.events.map(e => e.message);
  assert.ok(shown.some(m => m.includes('NWS: Gale Warning.')));
  for (const message of said) bodies.push(untilTicked(message));
  assert.deepEqual([...shown].sort(), [...bodies].sort());
  assert.ok(bodies.every(m => !WITHIN.test(m)));
  for (const message of said.filter(m => !/^within limits/m.test(m))) assert.equal(untilTicked(message).split('\n').slice(1).join('\n'), message.split('\n').slice(1).join('\n'), 'nothing but a "within" is left out');
  const above = 'No longer within saved limits · 2027-04-03 · Estero\nabove limits. Window 6:00–13:00 America/Los_Angeles.\nWind 17.0 kt\nAbove your numerical preferences; this does not evaluate route, entrance or catch success.\nRules: open.';
  assert.match(untilTicked(above), /^Now above saved limits .*\nabove limits\. Window/);
});

test('what goes to the phone holds no "within" until the account has ticked', async t => {
  const s = world(t), b = await s.skipper(), sent = [];
  s.trip(b.id, DAY, 6, 13);
  // The words are read where they are made into the notification, before they are encrypted.
  const encode = TextEncoder.prototype.encode;
  t.mock.method(TextEncoder.prototype, 'encode', function (value) { if (typeof value === 'string' && value.includes('SkipperCast trip update')) sent.push(value); return encode.call(this, value); });
  await s.tick();
  assert.equal(s.pushes.length, 1);
  assert.ok(sent.length, 'the notification was seen'); assert.match(sent[0], /Tick the terms/); assert.doesNotMatch(sent.join(), WITHIN);
  await tick(b);
  sent.length = 0; s.sql.prepare('UPDATE trips SET last_assessment=NULL').run(); s.sql.prepare('DELETE FROM delivery_receipts').run(); s.sql.prepare('DELETE FROM alert_events').run();
  await checkTrip(s.env, {...s.sql.prepare('SELECT * FROM trips').get()}, s.now, new Map());
  assert.match(sent.join(), /within limits\. Window/);
});

test('export holds the address and the ticks; deletion takes the address and every open link at once and keeps the tick four years under a random id', async t => {
  const s = world(t), b = await s.joined(), stay = await s.joined('stay@example.com');
  await tick(b); await tick(stay);
  s.minutes(16);
  const signIn = await s.link(s.browser()), add = await s.link(b, 'second@example.com', {add: true});
  const account = (await b.get('/api/privacy')).data.account;
  assert.equal(account.email.email, PAT);
  assert.deepEqual(account.terms.map(r => [r.version, r.words, r.language]), [[TRIP_TERMS.version, TRIP_TERMS.en.box, 'en']]);
  assert.deepEqual(account.email_links.map(r => r.email).sort(), [PAT, 'second@example.com']);
  assert.ok(!JSON.stringify(account).includes('stay@'));
  assert.doesNotMatch(JSON.stringify(account), /[0-9a-f]{64}/, 'not the hash of a link either');

  const closed = s.now;
  assert.equal((await b.json('/api/privacy', {confirmed: true}, 'DELETE')).status, 200);
  const left = s.dump();
  for (const secret of [PAT, 'second@example.com', b.id]) assert.ok(!left.includes(secret), secret);
  assert.deepEqual(s.all('account_email').map(r => r.email), ['stay@example.com']);
  for (const path of [signIn, add]) assert.equal((await s.browser().form(path)).status, 404);
  assert.equal(s.all('users').length, 1);
  const ticks = s.all('terms_acceptance'), kept = ticks.find(r => r.account !== stay.id);
  assert.equal(ticks.length, 2); assert.match(kept.account, /^closed-/); assert.equal(kept.words, TRIP_TERMS.en.box);
  assert.equal(kept.closed_at, new Date(closed).toISOString().slice(0, 10), 'the day, not the time');
  assert.deepEqual([ticks.find(r => r.account === stay.id).closed_at, (await stay.get('/api/terms')).data.accepted], [null, true]);
  const at = iso => Date.parse(iso);
  await prune(s.env, at('2031-04-02T18:00:00Z')); assert.equal(s.all('terms_acceptance').length, 2, 'the day before the four years are over');
  await prune(s.env, at('2031-04-03T20:00:00Z')); assert.deepEqual(s.all('terms_acceptance').map(r => r.account), [stay.id], 'an open account keeps its tick');
  // The same address later is a new person.
  s.set(FRIDAY + 24 * HOUR);
  const again = await s.joined();
  assert.notEqual(again.id, b.id); assert.equal((await again.get('/api/terms')).data.accepted, false);
});

test('a link nobody opened takes its address with it when it is out of date', async t => {
  const s = world(t);
  await s.link(s.browser());
  await prune(s.env, s.now + 14 * MINUTE); assert.equal(s.all('email_links').length, 1);
  await prune(s.env, s.now + 16 * MINUTE); assert.equal(s.all('email_links').length, 0);
});

test('no page, letter or panel line says go, safe or clear, and both languages say everything', () => {
  const lines = (value, path = '') => typeof value === 'string' ? [[path, value]] : typeof value === 'function' ? [[path, value('pat')]] : Object.entries(value).flatMap(([k, v]) => lines(v, `${path}.${k}`));
  const en = lines({...EMAIL_COPY.en, ...LINK_COPY.en}), es = lines({...EMAIL_COPY.es, ...LINK_COPY.es});
  assert.deepEqual(en.map(([p]) => p), es.map(([p]) => p));
  for (const [path, line] of [...en, ...es]) { assert.ok(line.trim(), path); assert.doesNotMatch(line, /\b(?:go|safe|clear|seguro|segura|despejado|adelante)\b/i, `${path}: ${line}`); }
  assert.equal(en.filter(([p, line]) => es.find(([q]) => q === p)[1] === line).length, 0, 'nothing left untranslated');
});
