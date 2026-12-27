// The made-up world of the safety stop's tests (tests/test_trip_safety.mjs, tests/test_trip_safety_walk.mjs): the simulated clock of trip-clock.mjs with
// made-up members and senders, and somebody signed in.
import {clock, HOUR, MINUTE} from './trip-clock.mjs';

const {app} = await import('../../server/app.ts');
const {plugs} = await import('../../server/trip-plugs.ts');
const {STAGED} = await import('../../server/trip-safety.ts');
const {useBucket} = await import('../../server/feeds.ts');
const {refreshBarReport} = await import('../../server/bar-report-read.ts');

export const pacific = (date, hour, minute = 0) => Date.parse(`${date}T00:00:00-07:00`) + hour * HOUR + minute * MINUTE;
export const THU = '2027-04-01', FRI = '2027-04-02', DAY = '2027-04-03', SUN = '2027-04-04', ZONE = 'PZZ645', ALL = ['push', 'email', 'text'];
export const OWN = {travel_mode: 'boat', boat_length_ft: 18, launch_point: 'morro-bay-public-launch', morning_hour: null}, AVILA = {...OWN, point: 'avila', launch_point: 'port-san-luis-launch'};
export const clockOf = at => new Intl.DateTimeFormat('en-GB', {timeZone: 'America/Los_Angeles', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(at).replace(',', '');
/** "Within" or "close" said of the limits. "We can't call this trip within" says it of nothing. */
export const SAYS = /WITHIN|CLOSE to|(?<!can't call this trip )within (?:your |saved )*limits|Within your|DENTRO|CERCA/;
/** One NWS notice with its own time of issue. */
export const issued = (event, sent, onset = pacific(DAY, 0), ends = pacific(SUN, 12)) => ({properties: {event, sent: typeof sent === 'number' ? new Date(sent).toISOString() : sent, onset: new Date(onset).toISOString(), effective: new Date(onset).toISOString(), ends: new Date(ends).toISOString(), expires: new Date(ends).toISOString()}});
export const CAUSE = 'The email sender was down. It is up again.';

export function world(t, start, people = {pat: {}, sam: {}}) {
  const s = clock(t, start), before = {...plugs}; t.after(() => Object.assign(plugs, before));
  Object.assign(s, {people, sent: [], answer: {}, n: 0, told: [], later: []});
  const {sendBatch} = s.env.TRIP_QUEUE; s.env.TRIP_QUEUE = {sendBatch: async list => { for (const m of list) if (m.delaySeconds && !m.body.tried) s.later.push({at: s.now + m.delaySeconds * 1000, body: m.body}); else await sendBatch([m]); }};
  s.env.IDENTITY_PROVIDER = 'skippercast'; useBucket(s.env);
  const sender = way => ({async send(env, message) { s.sent.push({way, at: s.now, ...message}); return s.answer[message.owner]?.[way] ?? s.answer[way] ?? {status: 'accepted', id: `${way}-made-up-${++s.n}`}; }});
  Object.assign(plugs, {memberOf: async (env, owner) => s.people[owner] ? {channels: ALL, anyHour: true, plan: 'exempt', since: start - 30 * 24 * HOUR, ...s.people[owner]} : null, text: sender('text'), email: sender('email'), promises: null, waitMs: 20,
    tellGraham: async (env, stop) => { s.told.push(stop); }});
  // What a push says is sealed for the phone, so it is read where its check wrote it: the free alert or the member's message that is being sent. A free alert that is out already is pushed again without its words.
  const alert = s.sql.prepare("SELECT e.message,e.status FROM delivery_receipts r JOIN alert_events e ON e.id=r.event_id WHERE e.owner=? AND r.status='sending' ORDER BY r.rowid DESC LIMIT 1"), row = s.sql.prepare("SELECT found,kind FROM trip_message WHERE owner=? AND at=? AND push='open' AND sending IS NOT NULL ORDER BY rowid LIMIT 1");
  s.pushes.push = function (p) { const a = alert.get(p.owner), m = row.get(p.owner, p.at); p.said = a ? a.status === 'pending' ? a.message : null : m ? m.kind + (m.kind !== 'missed' && !JSON.parse(m.found).warningsOnly && ['within', 'within-until', 'close', 'close-then-above'].includes(JSON.parse(m.found).assessment.call.result) ? ': WITHIN or CLOSE to' : m.kind === 'withdrawn' ? ': CALL WITHDRAWN' : JSON.parse(m.found).notices.map(n => ', ' + n.event).join('')) : null; return Array.prototype.push.call(this, p); };
  s.boat = (owner, extra = {}, hours = [6, 13], date = DAY) => s.trip(owner, date, hours[0], hours[1], {...OWN, ...extra});
  s.rows = (owner = 'pat') => s.sql.prepare('SELECT * FROM trip_message WHERE owner=? ORDER BY at,rowid').all(owner);
  s.short = (owner, from = 0) => s.rows(owner).filter(r => r.at >= from).map(r => `${clockOf(r.at)} ${r.kind} ${ALL.filter(c => r[c]).map(c => r[c] === 'accepted' ? c : `${c}:${r[c]}`).join('+')}`);
  s.kinds = (owner, from = 0) => s.rows(owner).filter(r => r.at >= from).map(r => r.kind);
  /** What a check found. Not the row of a restriction that he is only watched for. */
  s.checks = () => s.sql.prepare("SELECT which,state,at,seen,source_late,stop_id,trip_id FROM safety_check WHERE state<>'fine' AND NOT (which='restriction' AND state='again') ORDER BY rowid").all().map(r => ({...r}));
  s.stops = () => s.sql.prepare('SELECT * FROM safety_stop ORDER BY rowid').all().map(r => ({...r}));
  /** The Coast Guard's file is read, as the timer does. */
  s.read = async (now = s.now) => { s.set(now); await refreshBarReport(s.env, now); };
  /** The Coast Guard's file is read and one member is checked, at any minute. */
  s.again = async (now = s.now, owner = 'pat') => { await s.read(now); s.queued.push({owners: [owner], slot: 'again'}); await s.deliver(); };
  /** Nothing of one member's arrives, or nothing of anybody's. */
  s.deafen = owner => { const none = {text: {status: 'failed'}, email: {status: 'failed'}}; if (owner) { s.answer[owner] = none; s.sql.prepare('DELETE FROM subscriptions WHERE owner=?').run(owner); } else { Object.assign(s.answer, none); s.pushStatus = 400; } };
  s.stop = (at = s.now) => s.sql.prepare("INSERT INTO safety_stop(id,kind,open,at,seen,told) VALUES('stop-1','stopped','stopped',?,'Made up.',1)").run(at);
  s.lift = () => s.sql.exec("UPDATE safety_stop SET open=NULL");
  s.says = (from = 0) => [...s.sent.filter(m => m.at >= from).map(m => m.body), ...s.sql.prepare('SELECT message FROM alert_events WHERE created_at>=?').all(new Date(from).toISOString()).map(r => r.message)].filter(m => SAYS.test(m));
  return s;
}
export async function signIn(s, owner, role = null) {
  const token = owner.padEnd(43, 'x'), digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex');
  s.sql.prepare('INSERT OR IGNORE INTO users(id,created_at,display_name,role) VALUES(?,?,?,?)').run(owner, new Date(s.now).toISOString(), 'Made Up', role);
  s.sql.prepare('INSERT OR IGNORE INTO sessions(id,user_id,created_at,expires_at) VALUES(?,?,?,?)').run(digest, owner, new Date(s.now).toISOString(), Math.floor(s.now / 1000) + 30 * 86400);
  return '__Host-sc_session=' + token;
}
export async function call(s, owner, method, path, body, role) {
  const response = await app.fetch(new Request('https://skippercast.com' + path, {method, headers: {Cookie: await signIn(s, owner, role), Origin: 'https://skippercast.com', 'Content-Type': 'application/json'}, ...body ? {body: JSON.stringify(body)} : {}}), {...s.env, TEXT_ADVISOR_ENABLED: 'true'});
  return {status: response.status, body: await response.json().catch(() => null)};
}
export const admin = (s, path, body) => call(s, 'boss', body ? 'POST' : 'GET', '/api/admin/safety' + path, body, 'admin');
export const arrivedAt = (at, leave = []) => Object.fromEntries(Object.keys(STAGED).filter(k => !leave.includes(k)).map(k => [k, new Date(at).toISOString()]));
