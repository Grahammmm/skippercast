// One made-up week of the free alerts, for people who are no members: what each of them got, to the byte. free-alerts.json holds the same week as the code
// before members had a schedule told it (commit 289bf801158); tests/test_trip_members.mjs tells it again and compares.
// Only when the free alerts are meant to change: write the `got` of freeStory to that file, JSON.stringify(got, null, 1) and a line end.
import {bars, clock, HOUR, notice, TICK} from '../../helpers/trip-clock.mjs';

const {app} = await import('../../../server/app.ts');
const {TRIP_TERMS} = await import('../../../web/trip-page-terms.ts');
const at = text => Date.parse(text);
export const START = at('2027-03-31T12:00:00Z'), LAUNCH_DAY = '2027-04-03';
const between = (now, from, to) => now >= at(from) && now < at(to);

/** `set(s)`: what a test changes before the first check. Returns everything the people got, and what the runs cost. */
export async function freeStory(t, set = () => {}) {
  const spoken = [], encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  // The words of a push are read where they are encrypted.
  t.mock.method(crypto.subtle, 'encrypt', (how, key, data) => { spoken.push(new TextDecoder().decode(data).replace(/[\u0000-\u0002]+$/, '')); return encrypt(how, key, data); });
  const s = clock(t, START);
  s.env.IDENTITY_PROVIDER = 'skippercast';
  const own = {travel_mode: 'boat', boat_length_ft: 18, launch_point: 'morro-bay-public-launch', morning_hour: 4};
  s.trip('ann', LAUNCH_DAY, 6, 13, own);
  s.trip('ben', LAUNCH_DAY, 6, 13);                                              // saved before the form
  s.trip('cal', LAUNCH_DAY, 7, 11, {travel_mode: 'kayak', wind_limit: null, gust_limit: null, sea_limit: null});
  s.trip('dee', LAUNCH_DAY, 20, 4, {...own, morning_hour: 18, sea_limit: null}); // over midnight, a limit left blank
  s.trip('eve', LAUNCH_DAY, 6, 13, own);                                         // two trips
  s.sql.exec("DELETE FROM subscriptions WHERE owner='eve'"); s.trip('eve', LAUNCH_DAY, 5, 9, {...own, id: 'trip-eve-2', point: 'avila', launch_point: 'port-san-luis-launch'});
  s.trip('fay', LAUNCH_DAY, 6, 13, own); s.sql.exec("DELETE FROM subscriptions WHERE owner='fay'"); // no phone
  s.trip('gus', LAUNCH_DAY, 6, 13, own); s.trip('hal', LAUNCH_DAY, 6, 13, own);  // stop: on the way, and by removing the trip
  // They have ticked the terms: without that a "within" is held back (server/terms.ts), and that week was before it.
  for (const owner of ['ann', 'ben', 'cal', 'dee', 'eve', 'fay', 'gus', 'hal']) s.sql.prepare("INSERT OR IGNORE INTO terms_acceptance(id,account,version,words,language,accepted_at) VALUES(?,?,?,'made up','en',?)").run('tick-' + owner, owner, TRIP_TERMS.version, new Date(s.now).toISOString());
  set(s);
  s.wind = hour => hour >= at('2027-04-03T16:00:00Z') && s.now >= at('2027-04-03T10:00:00Z') ? 17 : hour >= at('2027-04-03T16:00:00Z') && between(s.now, '2027-04-01T05:00:00Z', '2027-04-01T17:00:00Z') ? 14 : 5;
  for (let now = START; now <= at('2027-04-04T14:00:00Z'); now += TICK) {
    s.set(now);
    s.readable = !between(now, '2027-04-01T21:00:00Z', '2027-04-01T22:30:00Z');
    s.pushStatus = between(now, '2027-04-03T00:55:00Z', '2027-04-03T01:20:00Z') || between(now, '2027-04-03T09:55:00Z', '2027-04-03T10:20:00Z') ? 503 : 201; // the evening message and the 3 am news fail at first
    if (now === at('2027-04-02T12:00:00Z')) s.sql.exec("UPDATE trips SET enabled=0,status='cancelled' WHERE owner='gus'");
    s.bar = now >= at('2027-04-03T15:00:00Z') ? bars(at('2027-04-03T15:00:00Z'), 'Restricted', '20 ft') : undefined;
    s.alerts = now >= at('2027-04-03T17:00:00Z') ? {PZZ645: [notice('Small Craft Advisory', 'PZZ645', at('2027-04-03T17:00:00Z'), at('2027-04-04T06:00:00Z'))]} : {};
    if (now === START + 30 * HOUR + TICK) await remove(s, 'hal');
    await s.tick(now);
  }
  const rows = (query, ...args) => s.sql.prepare(query).all(...args).map(row => ({...row})), people = "('ann','ben','cal','dee','eve','fay','gus','hal')";
  return {s, got: {
    events: rows(`SELECT id,trip_id,owner,kind,message,status,created_at,delivered_at FROM alert_events WHERE owner IN ${people} ORDER BY owner,created_at,id`),
    receipts: rows(`SELECT r.id,r.event_id,r.status,r.attempt_at,r.http_status FROM delivery_receipts r JOIN alert_events e ON e.id=r.event_id WHERE e.owner IN ${people} ORDER BY r.attempt_at,r.id`),
    trips: rows(`SELECT id,enabled,status,last_assessment,final_delivered_at,page_kept FROM trips WHERE owner IN ${people} ORDER BY id`),
    pushes: s.pushes.filter(p => people.includes(`'${p.owner}'`)), words: spoken, queries: s.runs.map(r => `${r.what} ${r.queries}`), left: s.queued.length, dead: s.dead.length,
  }};
}

/** Removed in the app, as the person does it. */
async function remove(s, owner) {
  const token = owner.padEnd(43, 'x'), digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex');
  s.sql.prepare('INSERT INTO users(id,created_at,display_name) VALUES(?,?,?)').run(owner, new Date(s.now).toISOString(), 'Made Up');
  s.sql.prepare('INSERT INTO sessions(id,user_id,created_at,expires_at) VALUES(?,?,?,?)').run(digest, owner, new Date(s.now).toISOString(), Math.floor(s.now / 1000) + 30 * 86400);
  const answer = await app.fetch(new Request('https://skippercast.com/api/trips', {method: 'DELETE', headers: {Cookie: `__Host-sc_session=${token}`, Origin: 'https://skippercast.com', 'Content-Type': 'application/json'}, body: JSON.stringify({id: 'trip-' + owner})}), s.env);
  if (answer.status !== 200) throw Error('not removed: ' + answer.status);
}
