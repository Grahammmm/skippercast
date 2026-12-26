// The weekend letter's world (K-19): the real Worker app, cron and queue on a memory database, the email module's own made-up Postmark, a made-up
// bucket for the removal log and a made-up Graham. Made-up people, example.com addresses, made-up keys; nothing leaves this computer.
import assert from 'node:assert/strict';
import {fakePostmark, statusCall} from '../fixtures/shared-email/fake-postmark.ts';
import {clock, HOUR, MINUTE, notice} from './trip-clock.mjs';

const {app} = await import('../../server/app.ts');
const {plugs} = await import('../../server/trip-plugs.ts');
export {plugs};
export const ORIGIN = 'https://skippercast.com', ZONE = 'PZZ645', STREAM = 'weekend-outlook', ADDRESS = 'Made-up Boats LLC, 1 Example Street, Morro Bay, CA 93442';
const POSTMARK = 'https://api.postmarkapp.com', realFetch = globalThis.fetch, PASSWORD = 'made-up-password-'.repeat(3);
/** The instant of a Pacific wall clock time, also in the weeks the clocks change. */
export function pacific(date, hour, minute = 0) {
  for (const offset of ['-07:00', '-08:00']) {
    const at = Date.parse(`${date}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00${offset}`);
    if (new Intl.DateTimeFormat('en-US', {timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23'}).format(at) === String(hour).padStart(2, '0')) return at;
  }
  throw Error('no such time');
}
export const THU = '2027-04-01', FRI = '2027-04-02', SAT = '2027-04-03';
export const SETTING = {on: true, from: '2027-03-01', until: '2027-11-30', address: ADDRESS, stream: STREAM};
export const gale = (from = pacific(FRI, 15), until = pacific(SAT, 21)) => notice('Gale Warning', ZONE, from, until);

export async function world(t, start = pacific(THU, 12), {on = true, setting = SETTING, yes = true} = {}) {
  const s = clock(t, start), postmark = await fakePostmark(), before = {...plugs}, elsewhere = globalThis.fetch;
  t.after(() => { postmark.close(); Object.assign(plugs, before); assert.ok(!/@|example\.com/.test(s.logs.join('\n')), 'an address is in a log line: ' + s.logs.join('\n')); });
  postmark.is.now = () => s.now;
  Object.assign(s, {postmark, sent: postmark.sent, calls: 0, onFetch: null, told: [], notes: [], bucketDown: false});
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input.url ?? input);
    if (!url.startsWith(POSTMARK)) return elsewhere(input, init);
    s.calls++; await s.onFetch?.(url);
    return realFetch(postmark.api + url.slice(POSTMARK.length), init);
  });
  Object.assign(plugs, {waitMs: 12000, tellGraham: async (_env, what) => { s.told.push(what.words); }});
  Object.assign(s.env, {IDENTITY_PROVIDER: 'skippercast', ASSETS: {fetch: async () => new Response('', {status: 404})},
    REMOVALS: {put: async name => { if (s.bucketDown) throw Error('down'); s.notes.push(name); return {}; }}}, on ? {EMAIL_NOTICE_LIVE: 'true', POSTMARK_SERVER_TOKEN: postmark.token, EMAIL_FROM: 'trips@skippercast.example.com',
    EMAIL_REPLY_TO: 'hello@skippercast.example.com', EMAIL_HASH_KEY: 'made-up-hash-key-'.repeat(3), EMAIL_LINK_KEY: 'made-up-link-key-'.repeat(3), EMAIL_STATUS_PASSWORD: PASSWORD} : {}, setting ? {WEEKEND_EMAIL: typeof setting === 'string' ? setting : JSON.stringify(setting)} : {});
  const cookies = new Map();
  /** A request of this person's browser (null: nobody signed in). `headers` null leaves out what a browser sends of itself. */
  s.send = async (path, {method = 'GET', body, form, who = 'pat', headers = {}} = {}) => {
    const cookie = cookies.get(who), own = method === 'GET' || headers === null ? {} : {Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin'};
    const response = await app.fetch(new Request(ORIGIN + path, {method, headers: {'CF-Connecting-IP': '198.51.100.7', ...cookie ? {Cookie: cookie} : {}, ...own, ...body ? {'Content-Type': 'application/json'} : form !== undefined ? {'Content-Type': 'application/x-www-form-urlencoded'} : {}, ...headers ?? {}},
      ...body ? {body: JSON.stringify(body)} : form !== undefined ? {body: form} : {}}), s.env);
    for (const set of response.headers.getSetCookie()) cookies.set(who, set.split(';')[0]);
    const text = await response.text(); let data = null; try { data = JSON.parse(text); } catch { /* a page */ }
    return {status: response.status, text, data, headers: response.headers};
  };
  s.status = event => app.fetch(new Request(ORIGIN + '/email/status', statusCall(event, PASSWORD)), s.env);
  s.rows = table => s.sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(r => ({...r}));
  /** Signs in by the link in a real letter, and takes that letter off the list of what was sent. */
  s.signIn = async (who, email = who + '@example.com') => {
    assert.equal((await s.send('/api/email-link', {method: 'POST', who, body: {email}})).status, 202);
    const path = /\/sign-in\/[0-9a-f]{64}/.exec(postmark.sent.pop().TextBody)[0];
    assert.equal((await s.send(path, {method: 'POST', who, form: ''})).status, 303);
    return (await s.send('/api/session', {who})).data.user.id;
  };
  s.tick_ = (who, on, port = 'morro-bay', lang = 'en') => s.send('/api/weekend-email', {method: 'POST', who, body: {on, port, version: 'weekend-1', lang}});
  /** Straight into the tables, for many at once. */
  s.people = (n, port = 'morro-bay', language = 'en') => {
    for (let i = 0; i < n; i++) {
      const id = `person-${port}-${String(i).padStart(4, '0')}`, at = new Date(start).toISOString();
      s.sql.prepare('INSERT INTO users(id,created_at) VALUES(?,?)').run(id, at);
      s.sql.prepare('INSERT INTO account_email(user_id,email,verified_at) VALUES(?,?,?)').run(id, `${id}@example.com`, at);
      s.sql.prepare('INSERT INTO weekend_email(id,account,port,language,version,words,agreed_at) VALUES(?,?,?,?,?,?,?)').run('tick-' + id, id, port, language, 'weekend-1', 'Made up.', at);
    }
  };
  s.link = mail => /https:\/\/skippercast\.com(\/email\/unsubscribe\/\S+)/.exec(mail.TextBody)[1];
  s.to = () => s.sent.map(m => m.To);
  /** Graham, signed in as an admin. */
  s.graham = async () => { const id = await s.signIn('graham'); s.sql.prepare("UPDATE users SET role='admin' WHERE id=?").run(id); };
  s.page = () => s.send('/admin/weekend', {who: 'graham'});
  s.waiting = async () => [...(await s.page()).text.matchAll(/action="\/admin\/weekend\/(\d+)"/g)].map(m => Number(m[1]));
  s.yes = (number, who = 'graham') => s.send('/admin/weekend/' + number, {method: 'POST', who, form: ''});
  if (on && yes && setting) { await s.graham(); for (const number of await s.waiting()) assert.equal((await s.yes(number)).status, 303); }
  return s;
}
export {HOUR, MINUTE, notice};
