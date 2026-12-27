// The safety stop after its first review: stored words, a stop that opens in the middle, checks that throw, ways without a sender, the time of a land warning,
// and the withdrawal on each way. The same made-up world as tests/test_trip_safety.mjs; every order of these events is in tests/test_trip_safety_walk.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import {bars, HOUR, MINUTE, notice, TICK} from './helpers/trip-clock.mjs';
import {pacific, FRI, DAY, SUN, ZONE, OWN, AVILA, SAYS, issued, world, call} from './helpers/trip-world.mjs';

const {plugs} = await import('../server/trip-plugs.ts');
const {checkOwnerTrips, checkTrips} = await import('../server/trips.ts');
const {app} = await import('../server/app.ts');
const {tripPageLink} = await import('../server/trip-page.ts');
const {TRIP_TERMS} = await import('../web/trip-page-terms.ts');
const {tripZones} = await import('../server/trip-zones.ts');
const {safetyChecks} = await import('../server/trip-safety.ts');
const {hash} = await import('../server/http.ts');
const {refreshBarReport} = await import('../server/bar-report-read.ts');
const {beforeChange} = await import('../server/trip-members.ts');

const BEACH = 'CAZ340', failed = {status: 'failed'};
/** Everything that went out since then and says "within" or "close": pushes, emails and texts, not what is only stored. */
const out = (s, from) => [...s.pushes.filter(p => p.at >= from && p.said).map(p => p.said), ...s.sent.filter(m => m.at >= from).map(m => m.body)].filter(m => SAYS.test(m));
/** The database, with something done right before a statement or a batch that has it, once. */
const before = (s, what, act, nth = 1) => { let n = 0; const now = async query => { if (what.test(query) && ++n === nth) await act(); };
  return {...s.env, DB: {prepare: q => { const p = s.env.DB.prepare(q); for (const way of ['run', 'first', 'all']) { const go = p[way].bind(p); p[way] = async () => { await now(q); return go(); }; } return p; }, batch: async list => { for (const q of list) await now(q.query); return s.env.DB.batch(list); }}}; };
const free = (t, people = {}) => { const s = world(t, pacific(FRI, 12), people); s.boat('zoe', AVILA, [8, 14]); return s; };

// ---- 1. stored words ---------------------------------------------------------------------------------------------------------

test('a free alert\'s day-before message that is still to be pushed: the stop takes its promise, and what is true now goes instead', async t => {
  const gale = s => { s.alerts = {[ZONE]: [issued('Gale Warning', s.now, pacific(DAY, 6), pacific(DAY, 20))]}; };
  await t.test('the same evening', async t => {
    for (const warned of [false, true]) await t.test(warned ? 'with a warning since' : 'nothing new', async t => {
      const s = free(t); await s.run(pacific(FRI, 17, 45)); s.pushStatus = 503; await s.tick(pacific(FRI, 18)); assert.match(s.said('zoe').at(-1).message, /^Day-before assessment[^]*within limits/); assert.equal(s.said('zoe').at(-1).status, 'pending');
      s.set(pacific(FRI, 18, 5)); s.stop(); if (warned) gale(s); s.pushStatus = 201; await s.tick(pacific(FRI, 18, 15)); assert.deepEqual(out(s, pacific(FRI, 18, 5)), []);
      const last = s.said('zoe').at(-1); assert.deepEqual([last.kind, last.status], ['final', 'delivered']); assert.match(last.message, warned ? /^Day-before assessment[^\n]*\nNWS: Gale Warning\./ : /We can't call this trip within your limits/); assert.equal(s.stored('zoe').call.result, null); assert.equal(s.stored('zoe').unsent, undefined);
      const n = s.pushes.length; await s.run(pacific(DAY, 5)); assert.equal(s.pushes.length, n, 'once, and no report that it was missed');
    });
  });
  await t.test('it may have arrived: an answer that did not come', async t => {
    const s = free(t); await s.run(pacific(FRI, 17, 45)); s.pushStatus = 0; await s.tick(pacific(FRI, 18)); s.stop(); s.pushStatus = 201; await s.run(pacific(FRI, 19)); assert.match(s.said('zoe').at(-1).message, /We can't call/); assert.equal(s.said('zoe').at(-1).status, 'delivered');
  });
  await t.test('on the day, with a warning since', async t => {
    const s = free(t); await s.run(pacific(FRI, 17, 45)); s.pushStatus = 503; await s.tick(pacific(FRI, 23, 45)); s.set(pacific(DAY, 0, 1)); s.stop(); gale(s); s.pushStatus = 201; await s.tick(pacific(DAY, 0, 15));
    assert.deepEqual(out(s, pacific(DAY, 0)), []); const last = s.said('zoe').at(-1); assert.deepEqual([last.kind, last.status], ['missed-final', 'delivered']); assert.match(last.message, /NWS: Gale Warning\./);
  });
  await t.test('and the report that it was missed, which holds a promise of its own', async t => {
    const s = free(t); await s.run(pacific(FRI, 17, 45)); s.pushStatus = 503; await s.tick(pacific(FRI, 23, 45)); await s.tick(pacific(DAY, 0)); const last = () => s.said('zoe').at(-1); assert.deepEqual([last().kind, last().status], ['missed-final', 'pending']); assert.match(last().message, SAYS);
    s.stop(); gale(s); s.pushStatus = 201; await s.tick(pacific(DAY, 0, 15)); assert.deepEqual(out(s, pacific(DAY, 0, 1)), []); assert.equal(last().status, 'delivered'); assert.match(last().message, /^Missed day-before[^\n]*\nNWS: Gale Warning\./);
  });
  await t.test('one without a promise goes as it is', async t => {
    const s = world(t, pacific(FRI, 12), {}); s.boat('zoe', {...AVILA, wind_limit: 4}, [8, 14]); await s.run(pacific(FRI, 17, 45)); s.pushStatus = 503; await s.tick(pacific(FRI, 18)); const {message} = s.said('zoe').at(-1); s.stop(); s.pushStatus = 201; await s.tick(pacific(FRI, 18, 15));
    assert.deepEqual([s.said('zoe').at(-1).message, s.said('zoe').at(-1).status], [message, 'delivered']);
  });
  await t.test('it can\'t be read whether a stop stands: the promise waits, and a new warning goes', async t => {
    const s = free(t); await s.run(pacific(FRI, 17, 45)); s.pushStatus = 503; await s.tick(pacific(FRI, 23, 45)); s.sql.exec('ALTER TABLE safety_stop RENAME TO gone'); s.pushStatus = 201; gale(s); await s.tick(pacific(DAY, 0, 15));
    assert.deepEqual(out(s, pacific(DAY, 0)), []); assert.match(s.said('zoe').at(-1).message, /NWS: Gale Warning\./); assert.equal(s.said('zoe').at(-1).status, 'delivered');
  });
});

// ---- 2. a stop that opens in the middle --------------------------------------------------------------------------------------------

test('a stop that opens after a check has made its message, and before it claims the send', async t => {
  await t.test('a member', async t => {
    const s = world(t, pacific(FRI, 12)); s.boat('pat', AVILA, [8, 14]); await checkOwnerTrips(before(s, /^INSERT OR IGNORE INTO trip_message/, () => s.stop()), 'pat', s.now);
    assert.deepEqual(out(s, 0), []); assert.deepEqual(s.short('pat'), ['Fri 12:00 first push+email+text'], 'the trip is checked again at once'); assert.match(s.sent.at(-1).body, /We can't call this trip/);
  });
  await t.test('his three trips: the ones behind it know it too', async t => {
    const s = world(t, pacific(FRI, 12)); for (const id of ['a', 'b', 'c']) { s.sql.exec('DELETE FROM subscriptions'); s.boat('pat', {...AVILA, id}, [8, 14]); } let n = 0;
    const env = before(s, /^INSERT OR IGNORE INTO trip_message/, () => {}); const {batch} = env.DB; env.DB.batch = async list => { if (list.some(q => /^INSERT OR IGNORE INTO trip_message/.test(q.query)) && ++n === 2) s.stop(); return batch(list); };
    await checkOwnerTrips(env, 'pat', s.now); const rows = s.rows(); assert.deepEqual(rows.map(r => [r.trip_id, JSON.parse(r.found).assessment.call.result]), [['a', 'within'], ['b', null], ['c', null]]); await s.tick(pacific(FRI, 12, 15)); assert.deepEqual(s.kinds('pat', s.now), ['withdrawn']);
  });
  await t.test('an apology that goes with it is not lost', async t => {
    const s = world(t, pacific(FRI, 12)); s.boat('pat', AVILA, [8, 14]); await s.run(pacific(FRI, 17, 45)); s.set(pacific(FRI, 19, 1)); await checkOwnerTrips(before(s, /^INSERT OR IGNORE INTO trip_message/, () => s.stop()), 'pat', s.now); assert.deepEqual(out(s, s.now), []); assert.ok(s.kinds('pat', s.now).includes('missed')); assert.ok(s.kinds('pat', s.now).includes('withdrawn'));
  });
  for (const [name, phone] of [['a free account', true], ['a free account without a phone', false]]) await t.test(name, async t => {
    const s = free(t); if (!phone) s.sql.exec('DELETE FROM subscriptions'); await checkOwnerTrips(before(s, phone ? /^INSERT OR IGNORE INTO delivery_receipts/ : /^UPDATE alert_events SET status=\?/, () => s.stop()), 'zoe', s.now);
    assert.deepEqual(out(s, 0), []); assert.equal(s.stored('zoe').call.result, null); assert.match(s.said('zoe').at(-1).message, /We can't call this trip/); assert.equal(s.said('zoe').at(-1).status, phone ? 'delivered' : 'in-app');
  });
  await t.test('and his day-before message', async t => {
    const s = free(t); await s.run(pacific(FRI, 17, 45)); s.set(pacific(FRI, 18)); await checkOwnerTrips(before(s, /^INSERT OR IGNORE INTO delivery_receipts/, () => s.stop()), 'zoe', s.now); assert.deepEqual(out(s, s.now), []); assert.match(s.said('zoe').at(-1).message, /^Day-before[^]*We can't call/); assert.equal(s.said('zoe').at(-1).status, 'delivered');
  });
});

test('a stop that opens while the trip page reads the forecast still counts, and the app keeps what speaks against a trip in an alert it takes back', async t => {
  const s = free(t); s.env.ASSETS = {fetch: async () => new Response('')}; await s.tick(); const link = await tripPageLink(s.env, 'trip-zoe'), {get} = s.env.FEEDS; let read = false;
  s.env.FEEDS = {get: async k => { const value = await get(k); if (!read) { read = true; s.stop(); } return value; }};
  const page = await (await app.fetch(new Request(link, {headers: {Cookie: ['__Host-sc_terms', TRIP_TERMS.version].join('=')}}), s.env)).text().then(x => x.replaceAll('&#39;', "'")); assert.equal(read, true); assert.doesNotMatch(page, SAYS); assert.match(page, /Any earlier call on this trip is withdrawn/);
  s.sql.exec("UPDATE alert_events SET message=replace(message,'Wind ','Hazard note: Long-period swell (9 ft at 17 s) at 9 am.' || char(10) || 'Wind ')"); const [event] = (await call(s, 'zoe', 'GET', '/api/trips')).body.events;
  assert.doesNotMatch(event.message, SAYS); assert.match(event.message, /CALL WITHDRAWN\.[^]*\nHazard note: Long-period swell/);
});

// ---- 3. a check that throws ------------------------------------------------------------------------------------------------------------

test('a check of a member\'s trip that throws again and again is written down from outside, and is a failure after an hour', async t => {
  const checks = s => s.checks().map(c => [c.which, c.state]);
  const until = async (s, end) => { for (let at = s.now; at <= end; at += TICK) { s.set(at); await checkOwnerTrips(s.env, 'pat', at).catch(() => {}); } };
  const story = async (t, {extra = AVILA, from = pacific(DAY, 5, 45)} = {}) => { const s = world(t, pacific(FRI, 12)); s.boat('pat', extra); await s.run(from); s.set(from + TICK); return s; };
  const broken = s => { s.people.pat = {plan: () => { throw Error('down'); }}; };
  await t.test('from the launch hour on', async t => {
    const s = await story(t); broken(s); await until(s, pacific(DAY, 6, 45)); assert.deepEqual([checks(s), s.stops()], [[['check', 'cannot']], []]); await until(s, pacific(DAY, 7)); assert.deepEqual(checks(s), [['check', 'failed']]); assert.equal(s.stops().length, 1); assert.match(s.stops()[0].seen, /could not be made for an hour/); assert.equal(s.told.length, 1);
    await until(s, pacific(DAY, 9)); assert.equal(s.checks().length, 1, 'one failure is one row');
    s.lift(); await until(s, pacific(DAY, 9, 45)); assert.equal(s.stops().length, 1); await until(s, pacific(DAY, 10)); assert.equal(s.stops().length, 2, 'an hour after the restart it is a new one');
  });
  await t.test('it works again in time, and the next hour is a new one', async t => {
    const s = await story(t); broken(s); await until(s, pacific(DAY, 6, 45)); s.people.pat = {}; await until(s, pacific(DAY, 7)); assert.deepEqual([checks(s), s.stops()], [[], []]); broken(s); await until(s, pacific(DAY, 8)); assert.deepEqual(s.stops(), [], 'both checks were made: nothing is left to check on this trip');
  });
  await t.test('through the entrance a restriction is looked for all the time', async t => {
    const s = await story(t, {extra: OWN, from: pacific(FRI, 13)}); broken(s); await until(s, pacific(FRI, 14)); assert.deepEqual(s.stops(), []); s.people.pat = {}; await until(s, pacific(FRI, 14, 15)); broken(s); await until(s, pacific(FRI, 15)); assert.deepEqual(s.stops(), []); await until(s, pacific(FRI, 15, 15)); assert.equal(s.stops().length, 1);
  });
  await t.test('before the launch hour, from another harbor, there is nothing to check', async t => { const s = await story(t, {from: pacific(FRI, 13)}); broken(s); await until(s, pacific(FRI, 18)); assert.deepEqual([checks(s), s.stops()], [[], []]); });
  await t.test('who is a member can\'t be found out: the trips that have a member\'s message count', async t => {
    const s = await story(t); s.boat('zoe', {...AVILA, id: 'trip-zoe'}); plugs.memberOf = async () => { throw Error('down'); }; await until(s, pacific(DAY, 7)); for (const at of [pacific(DAY, 6), pacific(DAY, 7)]) await checkOwnerTrips(s.env, 'zoe', at).catch(() => {});
    assert.deepEqual(s.checks().map(c => [c.trip_id, c.which, c.state]), [['trip-pat', 'check', 'failed']]); assert.equal(s.stops().length, 1);
  });
  await t.test('what is thrown inside the checks', async t => {
    const s = await story(t); s.alerts = {[ZONE]: [issued('Gale Warning', pacific(DAY, 5, 50))]}; s.sql.exec("CREATE TRIGGER no BEFORE INSERT ON safety_check WHEN NEW.which<>'check' BEGIN SELECT RAISE(ABORT,'down'); END"); await until(s, pacific(DAY, 7)); assert.equal(s.stops().length, 1); assert.ok(s.kinds('pat').includes('warning'), 'the messages went all the same');
  });
  await t.test('a send that throws after the checks is no failed check', async t => {
    const s = await story(t); s.alerts = {[ZONE]: [issued('Gale Warning', pacific(DAY, 5, 50))]}; const env = {...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { if (list.some(q => /INTO trip_message/.test(q.query))) throw Error('down'); return s.env.DB.batch(list); }}};
    for (const at of [pacific(DAY, 6), pacific(DAY, 6, 15)]) { s.set(at); await assert.rejects(checkOwnerTrips(env, 'pat', at)); } assert.ok(!checks(s).some(([which]) => which === 'check'));
  });
});

// ---- 4. whichever way his messages go ----------------------------------------------------------------------------------------------------

test('both checks run for a member whose ways have no sender with us', async t => {
  await t.test('the restriction: he switched on email, and nothing sends it', async t => { const s = world(t, pacific(FRI, 12), {pat: {channels: ['email']}}); plugs.email = null; s.boat('pat'); await s.tick(); s.bar = bars(pacific(FRI, 12, 5), 'Restricted', '20 ft'); await s.run(pacific(FRI, 12, 45)); assert.deepEqual(s.stops(), []); await s.tick(pacific(FRI, 13)); assert.deepEqual(s.checks().map(c => c.which), ['restriction']); assert.equal(s.stops().length, 1); assert.deepEqual(s.rows(), [], 'the free alerts are his'); });
  await t.test('push with a phone, and no key to send with', async t => { const s = world(t, pacific(FRI, 12), {pat: {channels: ['push']}}); delete s.env.VAPID_PRIVATE_KEY; s.boat('pat'); await s.tick(); s.bar = bars(pacific(FRI, 12, 5), 'Restricted', '20 ft'); await s.run(pacific(FRI, 13)); assert.equal(s.stops().length, 1); });
  for (const channels of [['push'], []]) await t.test(channels.length ? 'push without a phone is no way' : 'no way at all', async t => {
    const s = world(t, pacific(FRI, 12), {pat: {channels}}); s.boat('pat'); s.sql.exec('DELETE FROM subscriptions'); await s.tick(); s.bar = bars(pacific(FRI, 12, 5), 'Restricted', '20 ft'); await s.run(pacific(FRI, 15)); assert.deepEqual([s.checks(), s.stops()], [[], []]); assert.match(s.said('pat').at(-1).message, /RESTRICTS/);
  });
  await t.test('the launch check always', async t => {
    const s = world(t, pacific(FRI, 12), {pat: {channels: []}}); s.boat('pat', AVILA); await s.run(pacific(DAY, 3, 45)); assert.match(s.said('pat').at(-1).message, /within/); s.pushStatus = 400; s.alerts = {[ZONE]: [issued('Gale Warning', pacific(DAY, 4))]}; await s.run(pacific(DAY, 5, 45)); assert.deepEqual(s.stops(), []); await s.tick(pacific(DAY, 6)); assert.deepEqual(s.checks().map(c => c.which), ['launch']); assert.equal(s.stops().length, 1);
  });
  await t.test('words that are stored and reached nobody are not what he was told', async t => {
    const s = world(t, pacific(FRI, 12), {pat: {channels: []}}); s.pushStatus = 400; s.boat('pat', AVILA); await s.run(pacific(DAY, 3, 45)); assert.equal(s.stored('pat').unsent, true); s.alerts = {[ZONE]: [issued('Gale Warning', pacific(DAY, 4))]}; await s.run(pacific(DAY, 7)); assert.deepEqual(s.stops(), []);
  });
});

test('text is his only way, and he did not tick texts at night: the 45 minutes count from 5 am', async t => {
  const story = async (t, person, at, status = failed, hours = [8, 14]) => { const s = world(t, pacific(FRI, 12), {pat: {channels: ['text'], anyHour: false, ...person}}); s.boat('pat', {}, hours); await s.run(at - 5 * MINUTE); if (status) s.answer.text = status; s.bar = bars(at, 'Restricted', '20 ft'); return s; };
  await t.test('it goes at 5: no failure', async t => { const s = await story(t, {}, pacific(DAY, 1, 5), null); await s.run(pacific(DAY, 7)); assert.ok(s.short('pat').includes('Sat 05:00 restriction text')); assert.deepEqual(s.stops(), []); });
  await t.test('it fails at 5: a failure at 5:45, not before', async t => { const s = await story(t, {}, pacific(DAY, 1, 5)); await s.run(pacific(DAY, 5, 30)); assert.deepEqual(s.stops(), []); await s.tick(pacific(DAY, 5, 45)); assert.equal(s.stops().length, 1); });
  await t.test('the night begins inside the 45 minutes', async t => { const s = await story(t, {}, pacific(FRI, 20, 35)); await s.run(pacific(DAY, 5, 30)); assert.deepEqual(s.stops(), []); await s.tick(pacific(DAY, 5, 45)); assert.equal(s.stops().length, 1); });
  await t.test('by day as before', async t => { const s = await story(t, {}, pacific(FRI, 14, 5)); await s.run(pacific(FRI, 15)); assert.equal(s.stops().length, 1); });
  await t.test('the trip is over before 5: nobody could text him', async t => { const s = await story(t, {}, pacific(DAY, 1, 5), failed, [20, 4]); s.sql.exec(`UPDATE trips SET date='${FRI}'`); await s.run(pacific(DAY, 6)); assert.ok(!s.checks().some(c => c.which === 'restriction')); });
  for (const [name, person] of [['he ticked them', {anyHour: true}], ['another way of his failed', {channels: ['text', 'email']}], ['another way of his has no sender', {channels: ['text', 'email'], none: true}]]) await t.test(name + ': as before', async t => { const s = await story(t, person, pacific(DAY, 1, 5)); s.answer.email = failed; if (person.none) plugs.email = null; await s.run(pacific(DAY, 2)); assert.equal(s.stops().length, 1); });
  await t.test('push without a phone is no other way', async t => { const s = await story(t, {channels: ['text', 'push']}, pacific(DAY, 1, 5)); s.sql.exec('DELETE FROM subscriptions'); await s.run(pacific(DAY, 5, 30)); assert.deepEqual(s.stops(), []); });
  await t.test('the launch check stays', async t => { const s = await story(t, {}, pacific(DAY, 1, 5), failed, [4, 9]); await s.run(pacific(DAY, 4)); assert.deepEqual(s.checks().map(c => c.which), ['launch']); assert.equal(s.stops().length, 1); });
});

// ---- 5. a land warning -------------------------------------------------------------------------------------------------------------------

test('a land warning keeps its own time of issue, or the time we first read it', async t => {
  const s = world(t, pacific(FRI, 12)), region = globalThis.REGIONS['morro-bay'], point = region.forecast_points[0], surf = notice('High Surf Advisory', BEACH, pacific(DAY, 3), pacific(DAY, 21));
  const read = async now => { s.set(now); return (await tripZones(s.env, region, point, 'kayak', now, new Map())).alerts.map(a => [a.event, a.sent]); }, iso = at => new Date(at).toISOString();
  s.alerts[BEACH] = [{properties: {...surf.properties, sent: iso(pacific(FRI, 9))}}]; assert.deepEqual(await read(pacific(FRI, 12)), [['High Surf Advisory', iso(pacific(FRI, 9))]]);
  s.deaf.add(BEACH); assert.deepEqual(await read(pacific(FRI, 12, 15)), [['High Surf Advisory', iso(pacific(FRI, 9))]], 'and in what is kept'); s.deaf.clear();
  const {sent: _sent, effective: _effective, ...bare} = surf.properties; s.sql.exec('DELETE FROM job_state'); s.alerts[BEACH] = [{properties: bare}];
  for (const at of [pacific(FRI, 13), pacific(FRI, 13, 15), pacific(FRI, 15)]) assert.deepEqual(await read(at), [['High Surf Advisory', iso(pacific(FRI, 13))]], 'first read at 1 pm');
  s.alerts[BEACH] = []; await read(pacific(FRI, 16)); s.alerts[BEACH] = [{properties: bare}]; assert.deepEqual(await read(pacific(FRI, 17)), [['High Surf Advisory', iso(pacific(FRI, 17))]], 'one that comes back is a new one');
  // What the launch check makes of it: 45 minutes, and no "can't be read".
  const within = {checked_at: '', status: 'within limits', call: {result: 'within', blocks: []}, values: {}}, look = now => ({trip: {id: 't', last_assessment: JSON.stringify(within)}, savedAt: 0, memberSince: 0, boatFt: null, entrance: false, built: now, whole: () => within, ways: ['push'], anyHour: true, span: {launch: pacific(DAY, 7), end: pacific(DAY, 13)}, now, times: [pacific(DAY, 7) / 1000, pacific(DAY, 12) / 1000], bar: null, sent: [], rows: []});
  s.alerts[BEACH] = [{properties: {...bare, sent: iso(pacific(DAY, 6, 30))}}]; s.set(pacific(DAY, 7)); const zones = await tripZones(s.env, region, point, 'kayak', s.now, new Map()); await safetyChecks(s.env, {...look(s.now), zones}); assert.deepEqual(s.checks().map(c => c.state), ['again']);
});

// ---- 6. the withdrawal on each way ----------------------------------------------------------------------------------------------------------

test('the withdrawal goes by each of his ways until that one has accepted it, and never twice by one that has', async t => {
  const story = async (t, people = {pat: {}}) => { const s = world(t, pacific(FRI, 12), people); s.boat('pat', AVILA, [8, 14], SUN); await s.tick(); s.set(pacific(FRI, 13)); s.stop(); return s; }, back = s => s.short('pat', pacific(FRI, 13)).filter(r => /withdrawn|ended/.test(r));
  await t.test('email fails twice', async t => { const s = await story(t); s.answer.email = failed; await s.run(pacific(FRI, 13, 45)); s.answer = {}; await s.run(pacific(FRI, 17)); assert.deepEqual(back(s), ['Fri 13:00 withdrawn push+email:failed+text', 'Fri 13:30 withdrawn email:failed', 'Fri 14:00 withdrawn email']); });
  await t.test('text fails: three tries, as for every message', async t => { const s = await story(t); s.answer.text = failed; await s.run(pacific(FRI, 17)); assert.deepEqual(back(s), ['Fri 13:00 withdrawn push+email+text:failed', 'Fri 13:30 withdrawn text:failed', 'Fri 14:00 withdrawn text:failed']); });
  await t.test('email never says: three tries, half an hour apart', async t => { const s = await story(t); s.answer.email = {status: 'open', id: 'mail-made-up-open'}; await s.run(pacific(FRI, 17)); assert.deepEqual(back(s), ['Fri 13:00 withdrawn push+email:open+text', 'Fri 13:30 withdrawn email:open', 'Fri 14:00 withdrawn email:open']); });
  await t.test('and what is said in between does not end it', async t => { const s = await story(t); s.answer.email = failed; await s.tick(); s.alerts = {[ZONE]: [issued('Gale Warning', s.now, pacific(SUN, 6), pacific(SUN, 20))]}; await s.tick(pacific(FRI, 13, 15)); s.answer = {}; await s.run(pacific(FRI, 17)); assert.deepEqual(back(s).slice(1), ['Fri 13:30 withdrawn email']); assert.ok(s.kinds('pat').includes('warning')); });
  await t.test('nor a restart: then there is something else to say', async t => { const s = await story(t); s.answer.email = failed; await s.tick(); s.lift(); s.answer = {}; await s.tick(pacific(FRI, 13, 15)); assert.deepEqual(s.short('pat', s.now), ['Fri 13:15 resumed push+email+text']); await s.run(pacific(FRI, 17)); assert.equal(back(s).length, 1); });
  await t.test('the end too', async t => { const s = await story(t); s.sql.exec("UPDATE safety_stop SET kind='ended',open='ended'"); s.answer.email = failed; await s.run(pacific(FRI, 13, 15)); s.answer = {}; await s.run(pacific(FRI, 17)); assert.deepEqual(back(s), ['Fri 13:00 ended push+email:failed+text', 'Fri 13:30 ended email']); });
  await t.test('a promise whose answer never came, taken back after more than half an hour', async t => {
    const s = world(t, pacific(FRI, 12), {pat: {channels: ['email']}}); s.boat('pat', AVILA, [8, 14], SUN); const env = {...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { if (list.some(q => /^UPDATE trip_message/.test(q.query))) throw Error('stopped'); return s.env.DB.batch(list); }}};
    await assert.rejects(checkOwnerTrips(env, 'pat', s.now)); assert.equal(s.sent.length, 1); s.set(s.now + HOUR); s.stop(); await s.tick(); assert.ok(s.kinds('pat').includes('withdrawn'));
  });
});

test('the check started by hand: many trips of members at their launch hour, page by page, within the database calls of a run, and each is looked at', async t => {
  for (const [name, channels] of [['ways that can send', ['push', 'email', 'text']], ['no way that can', ['email']]]) await t.test(name, async t => {
    const owners = Array.from({length: 24}, (_, i) => `m${String(i).padStart(2, '0')}`), s = world(t, pacific(DAY, 5, 45), Object.fromEntries([...owners, 'zoe'].filter(o => o !== 'zoe').map(o => [o, {channels}])));
    if (channels.length === 1) plugs.email = null;
    for (const owner of [...owners, 'zoe']) s.boat(owner, AVILA);
    s.set(pacific(DAY, 6, 1)); const pages = []; let cursor = '', checked = 0;
    do {
      let calls = 0; const DB = {prepare: q => { calls++; return s.env.DB.prepare(q); }, batch: list => { calls -= list.length - 1; return s.env.DB.batch(list); }};
      const page = await checkTrips({...s.env, DB}, cursor); pages.push(calls); checked += page.checked; cursor = page.next_cursor; assert.ok(pages.length < 40, 'it gets further');
    } while (cursor);
    assert.ok(Math.max(...pages) <= 46, `database calls of each page: ${pages}`); assert.equal(checked, 25);
    assert.deepEqual(s.sql.prepare("SELECT DISTINCT trip_id FROM safety_check WHERE which='launch' ORDER BY trip_id").all().map(r => r.trip_id).length, 24, 'each member\'s trip had its launch check');
  });
});

test('the check started by hand: five phones and five alerts to push again leave room for the trips and the stopped watch behind them', async t => {
  const s = world(t, pacific(FRI, 12), {pat: {}, sam: {}}); for (const owner of ['ann', 'pat', 'sam']) s.boat(owner, AVILA);
  await s.tick(); for (let i = 2; i < 6; i++) s.sql.prepare("INSERT INTO subscriptions SELECT 'sub-ann-'||?,owner,endpoint||'-'||?,p256dh,auth,created_at FROM subscriptions WHERE id='sub-ann'").run(i, i);
  s.set(pacific(FRI, 12, 20)); const at = new Date(s.now).toISOString();
  for (let i = 0; i < 5; i++) {
    s.sql.prepare("INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at,status) SELECT ?,id,owner,'update','Made up.',?,'delivered' FROM trips WHERE owner='ann'").run('old-' + i, at);
    for (const {id} of s.sql.prepare("SELECT id FROM subscriptions WHERE owner='ann'").all()) s.sql.prepare("INSERT INTO delivery_receipts(id,event_id,subscription_id,status,attempt_at,http_status) VALUES(?,?,?,'failed',?,503)").run(await hash(`old-${i}:${id}`), 'old-' + i, id, at);
  }
  assert.equal((await call(s, 'sam', 'DELETE', '/api/trips', {id: 'trip-sam'})).status, 200);
  s.set(pacific(FRI, 12, 40)); const run = async () => { const pages = []; let cursor = '', checked = 0;
    do {
      let calls = 0; const DB = {prepare: q => { calls++; return s.env.DB.prepare(q); }, batch: list => { calls -= list.length - 1; return s.env.DB.batch(list); }};
      const page = await checkTrips({...s.env, DB}, cursor); pages.push(calls); checked += page.checked; cursor = page.next_cursor; assert.ok(pages.length < 20, 'it gets further');
    } while (cursor);
    return {pages, checked}; };
  const again = () => s.sql.prepare("SELECT COUNT(*) AS n FROM delivery_receipts WHERE event_id LIKE 'old-%' AND status='accepted'").get().n;
  const first = await run(); assert.ok(Math.max(...first.pages) <= 46, `database calls of each page: ${first.pages}`); assert.equal(first.checked, 2);
  assert.ok(again() > 0 && again() < 25, `some were pushed again, the others wait: ${again()}`); assert.ok(s.kinds('sam').includes('stopped'), 'and who stopped a watch is told');
  for (let i = 0; i < 6; i++) { s.set(s.now + TICK); const {pages} = await run(); assert.ok(Math.max(...pages) <= 46, `database calls of each page: ${pages}`); }
  assert.equal(again(), 25, 'the next checks push the rest');
});

test('a trip that he changes after its launch, before the check of that hour comes: judged is the trip as it was', async t => {
  const tickTerms = s => s.sql.prepare("INSERT INTO terms_acceptance(id,account,version,words,language,accepted_at) VALUES('tick','pat',?,'made up','en',?)").run(TRIP_TERMS.version, new Date(s.now).toISOString());
  const start = async (t, people) => { const s = world(t, pacific(FRI, 12), people); s.boat('pat', AVILA); tickTerms(s); await s.tick(); await s.tick(pacific(DAY, 4, 45)); s.set(pacific(DAY, 4, 50)); return s; };
  // The run at 6:00 is lost, and at 6:05 he goes from the other harbor.
  const change = async s => { await s.run(pacific(DAY, 5, 45)); s.set(pacific(DAY, 6, 5)); assert.equal((await call(s, 'pat', 'PATCH', '/api/trips', {id: 'trip-pat', launch_point: OWN.launch_point})).status, 200); };
  const launch = s => s.sql.prepare("SELECT state,seen,at FROM safety_check WHERE which='launch'").all();
  await t.test('a restriction at the entrance that was not his at 6:00 is no failure', async t => {
    const s = await start(t, {pat: {}}); s.bar = bars(pacific(DAY, 4, 50), 'Restricted', 'Recreational:20 / Uninspected Passenger Vessels:20'); await change(s);
    assert.deepEqual(launch(s).map(r => r.state), ['fine']); await s.tick(pacific(DAY, 6, 15)); assert.deepEqual(launch(s).map(r => r.state), ['fine']); assert.equal(s.stops().filter(r => /A trip began/.test(r.seen)).length, 0);
  });
  for (const [name, people] of [['by the schedule', {pat: {}}], ['by the free alerts', {pat: {channels: ['email']}}]]) await t.test('a warning that he was not told of is one: ' + name, async t => {
    const s = await start(t, people); if (people.pat.channels) plugs.email = null;
    assert.match(JSON.stringify([s.said('pat'), s.rows()]), /within/); s.alerts = {[ZONE]: [issued('Gale Warning', s.now)]}; s.deafen(); await change(s);
    assert.deepEqual(launch(s).map(r => [r.state, r.at]), [['failed', pacific(DAY, 6, 5)]]); assert.match(launch(s)[0].seen, /NWS Gale Warning/); assert.equal(s.stops().length, 1);
  });
  const patch = (s, launch_point) => call(s, 'pat', 'PATCH', '/api/trips', {id: 'trip-pat', launch_point}), stands = s => s.sql.prepare("SELECT launch_point FROM trips WHERE id='trip-pat'").get().launch_point;
  await t.test('what can\'t be judged now has to wait: the change is refused, whatever it was that failed, and goes through a minute later', async t => {
    for (const [name, fail] of [['who he is', s => { plugs.memberOf = async () => { throw Error('Made up.'); }; }], ['the trip can\'t be read again', s => { s.env = before({env: s.env}, /^SELECT \* FROM trips WHERE id=\? AND owner=\?$/, () => { throw Error('Made up.'); }, 2); }],
      ['the result can\'t be written', s => { s.env = before({env: s.env}, /INSERT INTO safety_check/, () => { throw Error('Made up.'); }); }]]) await t.test(name, async t => {
      const s = await start(t, {pat: {}}); s.alerts = {[ZONE]: [issued('Gale Warning', s.now)]}; s.deafen(); await s.run(pacific(DAY, 5, 45)); s.set(pacific(DAY, 6, 5)); const {env} = s, {memberOf} = plugs; fail(s);
      assert.equal((await patch(s, OWN.launch_point)).status, 503); assert.equal(stands(s), AVILA.launch_point); assert.deepEqual(launch(s), []);
      s.env = env; plugs.memberOf = memberOf; s.set(pacific(DAY, 6, 6)); assert.equal((await patch(s, OWN.launch_point)).status, 200); assert.deepEqual(launch(s).map(r => r.state), ['failed']);
    });
  });
  await t.test('two changes at once: the slower one, decided on what is no longer so, is refused, and the late check judges the trip that stands', async t => {
    for (const [name, wanted, late] of [['it wanted what it had read', AVILA.launch_point, false], ['it wanted something else', OWN.launch_point, true]]) await t.test(name, async t => {
      const s = await start(t, {pat: {}}), {env} = s, other = () => s.sql.prepare("UPDATE trips SET launch_point=?,saved_at=? WHERE id='trip-pat'").run(OWN.launch_point, new Date(s.now).toISOString());
      if (late) s.set(pacific(DAY, 6, 5)); s.env = before({env}, /UPDATE trips SET launch_point/, other); assert.equal((await patch(s, wanted)).status, 409); s.env = env; assert.equal(stands(s), OWN.launch_point); assert.equal((await patch(s, AVILA.launch_point)).status, 200);
    });
    const s = await start(t, {pat: {}}), read = s.sql.prepare("SELECT * FROM trips WHERE id='trip-pat'").get();
    assert.equal((await patch(s, OWN.launch_point)).status, 200); await s.tick(pacific(DAY, 5)); assert.match(JSON.stringify(s.rows().at(-1)), /within/);
    s.set(pacific(DAY, 5, 5)); s.bar = bars(s.now, 'Restricted', 'Recreational:20 / Uninspected Passenger Vessels:20'); s.deafen(); await s.run(pacific(DAY, 5, 45)); s.set(pacific(DAY, 6, 5));
    assert.equal(await beforeChange(s.env, read, s.now), 'changed'); assert.deepEqual(launch(s), []); await s.tick(pacific(DAY, 6, 15)); assert.deepEqual(launch(s).map(r => r.state), ['failed']);
  });
  await t.test('in the last minute before the launch a change waits: it could be written after it', async t => {
    for (const [at, status] of [[pacific(DAY, 5, 58), 200], [pacific(DAY, 5, 59) + 1, 503], [pacific(DAY, 6) - 1, 503], [pacific(DAY, 6), 200]]) await t.test(new Date(at).toISOString(), async t => {
      const s = await start(t, {pat: {}}); s.set(at); assert.equal((await patch(s, OWN.launch_point)).status, status); assert.equal(launch(s).length, at < pacific(DAY, 6) ? 0 : 1); assert.equal(stands(s), status === 200 ? OWN.launch_point : AVILA.launch_point);
    });
  });
  await t.test('two changes in one millisecond are two versions', async t => {
    const s = await start(t, {pat: {}}), {env} = s; s.env = before({env}, /UPDATE trips SET launch_point/, () => s.sql.prepare("UPDATE trips SET launch_point=? WHERE id='trip-pat'").run(OWN.launch_point));
    assert.equal((await patch(s, AVILA.launch_point)).status, 409); assert.equal(stands(s), OWN.launch_point);
    const read = s.sql.prepare("SELECT * FROM trips WHERE id='trip-pat'").get(); assert.equal(await beforeChange(env, {...read, launch_point: AVILA.launch_point}, s.now), 'changed');
  });
  await t.test('a restriction that he was not told of in his 45 minutes, before he goes from another harbor', async t => {
    for (const [name, minute, want] of [['they are over', 55, ['failed']], ['they are not', 35, []]]) await t.test(name, async t => {
      const s = world(t, pacific(FRI, 11, 45), {pat: {}}); s.boat('pat', OWN, [18, 21], FRI); tickTerms(s); await s.tick(); await s.tick(pacific(FRI, 12)); s.deafen(); s.bar = bars(pacific(FRI, 12, 5), 'Restricted', 'Recreational:20 / Uninspected Passenger Vessels:20');
      // The timer reads the file, and his own checks are lost.
      for (const at of [pacific(FRI, 12, 15), pacific(FRI, 12, 30), pacific(FRI, 12, 45)].filter(at => at < pacific(FRI, 12, minute))) { s.set(at); await refreshBarReport(s.env, at); }
      s.set(pacific(FRI, 12, minute)); assert.equal((await patch(s, AVILA.launch_point)).status, 200); await s.run(pacific(FRI, 14));
      assert.deepEqual(s.sql.prepare("SELECT state FROM safety_check WHERE which='restriction' AND state='failed'").all().map(r => r.state), want); assert.equal(s.stops().length, want.length);
    });
  });
  await t.test('before the launch nothing is judged', async t => {
    const s = await start(t, {pat: {}}); s.set(pacific(DAY, 5, 50)); assert.equal((await call(s, 'pat', 'PATCH', '/api/trips', {id: 'trip-pat', launch_point: OWN.launch_point})).status, 200); assert.deepEqual(launch(s), []);
  });
});

test('two checks of one launch: the one that is done first holds, and a later one opens no stop beside it', async t => {
  const s = world(t, pacific(FRI, 12)); s.boat('pat', AVILA); await s.tick(); await s.tick(pacific(DAY, 4, 45)); s.set(pacific(DAY, 4, 50)); s.alerts = {[ZONE]: [issued('Gale Warning', s.now)]}; s.deafen(); await s.run(pacific(DAY, 5, 45)); s.set(pacific(DAY, 6));
  const id = await hash(`trip-pat:launch:${pacific(DAY, 6)}`), other = before(s, /INSERT OR IGNORE INTO safety_stop/, () => s.sql.prepare("INSERT INTO safety_check(id,trip_id,which,state,first_at,at,seen) VALUES(?,'trip-pat','launch','fine',?,?,'')").run(id, s.now, s.now));
  await checkOwnerTrips(other, 'pat', s.now); assert.equal(s.sql.prepare('SELECT state FROM safety_check WHERE id=?').get(id).state, 'fine'); assert.deepEqual(s.stops(), []);
});
