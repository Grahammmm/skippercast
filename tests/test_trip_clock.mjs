// K-03: saved trips are checked by the clock, every 15 minutes from 72 hours before launch until the trip ends, whether or not a new forecast
// came, with every alert zone of the trip. The clock, the forecast, the alerts, the phones and the people are made up (helpers/trip-clock.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {Hono} from 'hono';
import {clock, notice, HOUR, MINUTE, TICK} from './helpers/trip-clock.mjs';
import {TRIP_TERMS} from '../web/trip-page-terms.ts';
const {trips: routes} = await import('../server/routes/trips.ts');
const {ClientError} = await import('../server/errors.ts');
const {checkOwnerTrips, tripSpan, WATCH_MS} = await import('../server/trips.ts');

const at = text => Date.parse(text), MARINE = 'PZZ645', BEACH = 'CAZ340';
const since = (list, from) => list.filter(e => e.at > from);
const COULD_NOT = /Could not check/;

// Wednesday, February 10, 2027 (PST). Evening: Alice's trip is on Friday, Bob's tomorrow, Carol is out until 11 pm, Dave goes on May 1.
function evening(t) {
  const s = clock(t, at('2027-02-10T17:30:00-08:00'));
  s.trip('alice', '2027-02-12', 7, 13); s.trip('bob', '2027-02-11', 7, 13); s.trip('carol', '2027-02-10', 17, 23, {created_at: '2027-02-09T18:00:00.000Z'});
  s.trip('dave', '2027-05-01', 7, 13);
  return s;
}
for (const [how, stop, deadline] of [
  ['is no longer built', (s, now) => { s.built = now; }, 3 * HOUR],
  ['can no longer be read', s => { s.readable = false; }, 0],
]) test(`the feed stops: every trip gets "could not check" within 30 minutes, and a new advisory still arrives (the feed ${how})`, async t => {
  const s = evening(t), watched = ['alice', 'bob', 'carol'], stopped = at('2027-02-10T18:30:00-08:00');
  await s.run(stopped - TICK);
  assert.deepEqual(watched.map(o => s.said(o).at(-1).kind), ['initial', 'final', 'missed-final'], 'before the feed stops: each is told, and nothing is wrong');
  for (const o of watched) assert.doesNotMatch(s.said(o).at(-1).message, COULD_NOT, o);
  stop(s, stopped);
  await s.run(stopped + deadline);   // a forecast of three hours is still good
  if (deadline) for (const o of watched) assert.deepEqual(since(s.said(o), stopped), [], `${o}: nothing while the forecast is under three hours old`);
  s.set(stopped + deadline + (deadline ? TICK : 0));
  await s.run(stopped + deadline + 30 * MINUTE);
  for (const o of watched) {
    const news = since(s.said(o), stopped - 1);
    assert.equal(news.length, 1, `${o}: told once`); assert.match(news[0].message, COULD_NOT); assert.equal(news[0].status, 'delivered');
    assert.ok(news[0].at - (stopped + deadline) <= 30 * MINUTE, `${o}: within 30 minutes`);
  }
  // NWS posts an advisory while there is no forecast. It covers tonight and the next two days.
  const issued = s.now + MINUTE;
  s.alerts[MARINE] = [notice('Small Craft Advisory', MARINE, issued, issued + 60 * HOUR)];
  s.set(s.now + TICK); await s.tick();
  for (const o of watched) {
    const [news, ...more] = since(s.said(o), issued);
    assert.match(news.message, /Applicable marine advisory/, o); assert.deepEqual(more, []); assert.equal(news.status, 'delivered');
    assert.deepEqual(s.stored(o).warnings, ['Small Craft Advisory']); assert.ok(s.stored(o).call.blocks.includes('nws'));
  }
  // A second, worse one is news too, though the first already kept the trip from being called.
  s.alerts[MARINE].push(notice('Gale Warning', MARINE, s.now, s.now + 60 * HOUR));
  s.set(s.now + TICK); await s.tick();
  for (const o of watched) assert.deepEqual(s.stored(o).warnings, ['Gale Warning', 'Small Craft Advisory'], o);
  // The forecast is back: said once, also to Carol, who is out.
  const before = watched.map(o => s.said(o).length);
  s.built = undefined; s.readable = true; s.set(s.now + TICK);
  await s.run(s.now + TICK);
  assert.deepEqual(watched.map(o => s.said(o).length), before.map((n, i) => n + (i === 2 && s.now > at('2027-02-10T23:00:00-08:00') ? 0 : 1)));
  assert.doesNotMatch(s.said('alice').at(-1).message, COULD_NOT);
  assert.deepEqual([s.said('dave'), s.pushes.filter(p => p.owner === 'dave')], [[], []], 'a trip months ahead hears nothing of it');
});

test('a beach-only surf notice reaches a kayak trip', async t => {
  const s = clock(t, at('2027-02-10T09:00:00-08:00')), day = '2027-02-12';
  for (const mode of ['kayak', 'shore', 'dive', 'boat', 'charter', null]) s.trip(String(mode), day, 7, 13, {travel_mode: mode});
  await s.tick();
  const beach = ['kayak', 'shore', 'dive'], water = ['boat', 'charter', 'null'], posted = s.now + MINUTE;
  s.alerts[BEACH] = [notice('High Surf Advisory', BEACH, at(day + 'T03:00:00-08:00'), at(day + 'T21:00:00-08:00')), notice('Freeze Warning', BEACH, at(day + 'T03:00:00-08:00'), at(day + 'T09:00:00-08:00'))];
  s.set(s.now + TICK); await s.tick();
  for (const o of beach) {
    const news = since(s.said(o), posted);
    assert.equal(news.length, 1, o); assert.equal(news[0].status, 'delivered');
    assert.equal(news[0].message.split('\n')[1], 'NWS: High Surf Advisory.', o + ': named first in what was sent');
    assert.deepEqual(s.stored(o).warnings, ['High Surf Advisory'], `${o}: the surf notice by name, and nothing about the cold`);
    assert.notEqual(s.stored(o).status, 'within limits'); assert.equal(s.stored(o).call.result, null);
  }
  for (const o of water) assert.deepEqual(since(s.said(o), posted), [], `${o}: the beach zones are not this trip's`);
  // The beach zone alone goes quiet for an hour: those trips could not be checked, and the notice is still known.
  s.deaf.add(BEACH); const quiet = s.now; s.set(s.now + TICK);
  await s.run(quiet + 45 * MINUTE);
  for (const o of beach) assert.deepEqual(since(s.said(o), quiet), [], `${o}: one missed read is not an unread zone`);
  s.set(quiet + HOUR); await s.tick();
  for (const o of beach) {
    assert.equal(since(s.said(o), quiet).length, 1, o); assert.deepEqual(s.stored(o).warnings, ['High Surf Advisory']);
    assert.ok(s.stored(o).call.blocks.includes('unchecked')); assert.ok(s.stored(o).issues.includes('Marine advisories unavailable'));
  }
  for (const o of water) assert.deepEqual(since(s.said(o), quiet), [], o);
});

/** The trip routes for one signed-in, made-up person. */
const api = (s, owner) => { const app = new Hono(); app.use(async (c, next) => { c.set('owner', owner); await next(); }); app.route('/', routes); app.onError((e, c) => c.json({error: e.message}, e instanceof ClientError ? 400 : 500)); return (method, body) => app.request('/api/trips', {method, ...(body ? {body: JSON.stringify(body)} : {})}, s.env); };
test('a trip 80 days out shows a forecast and sends nothing', async t => {
  const {useBucket} = await import('../server/feeds.ts');
  const start = at('2027-02-10T10:00:00-08:00'), s = clock(t, start), call = api(s, 'dave'), form = {region: 'morro-bay', point: 'central', species: 'reef', start_hour: 7, end_hour: 13, wind_limit: 12, gust_limit: 18, sea_limit: 6};
  useBucket(s.env); s.phone('dave');
  s.sql.prepare('INSERT INTO terms_acceptance(id,account,version,words,language,accepted_at) VALUES(?,?,?,?,?,?)').run('t', 'dave', TRIP_TERMS.version, 'x', 'en', 'x');
  assert.equal((await call('POST', {...form, date: '2027-05-12'})).status, 400, '91 days ahead is refused');
  assert.equal((await call('POST', {...form, date: '2027-05-01', travel_mode: 'swim'})).status, 400);
  assert.equal((await call('POST', {...form, date: '2027-05-01', travel_mode: 'kayak'})).status, 201);
  const shown = async () => (await (await call('GET')).json()).trips[0];
  // No model reaches 80 days: it says so with blanks, never with a guess. Where the forecast has the day, its numbers show.
  assert.deepEqual((await shown()).forecast, {wind: null, gust: null, sea: null});
  s.reach = 81 * 24;
  const trip = await shown();
  assert.deepEqual(trip.forecast, {wind: 5, gust: 7, sea: 2}); assert.deepEqual([trip.travel_mode, trip.last_assessment], ['kayak', null]);
  s.readable = false; assert.equal((await shown()).forecast, null, 'a forecast that can\'t be read is not "none yet"'); s.readable = true;
  s.reach = 120; s.alerts[MARINE] = [notice('Gale Warning', MARINE, start, start + 90 * 24 * HOUR)];
  const launch = at('2027-05-01T07:00:00-07:00');
  for (let now = start; now < launch - WATCH_MS; now += 6 * HOUR) await s.tick(now);
  await s.tick(launch - WATCH_MS - TICK);
  assert.deepEqual([s.said('dave'), s.pushes, s.nwsReads], [[], [], []], 'not checked, so nothing to send, before 72 hours');
  await s.tick(launch - WATCH_MS);
  assert.deepEqual(s.said('dave').map(e => [e.kind, e.status, e.at]), [['initial', 'delivered', launch - WATCH_MS]]);
  assert.equal('forecast' in await shown(), false, 'from here on the check speaks for the trip');
});

test('one trip is checked 288 times in the 72 hours before launch, then until it ends', async t => {
  const launch = at('2027-02-13T06:00:00-08:00'), end = at('2027-02-13T13:00:00-08:00'), start = launch - WATCH_MS - 2 * HOUR, s = clock(t, start), lines = [];
  s.trip('erin', '2027-02-13', 6, 13, {travel_mode: 'kayak'});
  const local = now => new Intl.DateTimeFormat('en-US', {timeZone: 'America/Los_Angeles', weekday: 'short', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(now);
  // The story: the forecast stops for six hours on Thursday; the sea lies down on Friday evening after the day-before message; at 3 am the wind
  // comes up for Saturday 11 am; NWS posts a surf notice for the beach at 9 am, while she is out.
  const windy = now => e => now >= at('2027-02-13T03:00:00-08:00') && e >= at('2027-02-13T11:00:00-08:00') ? 16 : 5;
  const story = [
    [launch - WATCH_MS, 'initial', 'first check, 72 hours before launch'],
    [at('2027-02-11T15:15:00-08:00'), 'retraction', 'the forecast is over 3 hours old'],
    [at('2027-02-11T18:00:00-08:00'), 'update', 'the forecast is back'],
    [at('2027-02-12T18:00:00-08:00'), 'final', 'the evening before'],
    [at('2027-02-13T03:00:00-08:00'), 'retraction', 'the wind forecast goes over the limit'],
    [at('2027-02-13T09:15:00-08:00'), 'update', 'a surf notice for the beach'],
  ];
  let checks = 0, afloat = 0;
  const told = [];
  for (let now = start; now <= end + 2 * HOUR; now += TICK) {
    s.built = now >= at('2027-02-11T12:00:00-08:00') && now < at('2027-02-11T18:00:00-08:00') ? at('2027-02-11T12:00:00-08:00') : undefined;
    s.wind = windy(now); s.sea = () => now > at('2027-02-12T20:00:00-08:00') ? 1 : 2;
    if (now > at('2027-02-13T09:00:00-08:00')) s.alerts[BEACH] = [notice('High Surf Advisory', BEACH, now, end + HOUR)];
    s.nwsReads.length = 0;
    await s.tick(now);
    const checked = s.nwsReads.length > 0, news = s.said('erin').filter(e => e.at === now);
    assert.equal(checked, now >= launch - WATCH_MS && now <= end, local(now));
    if (checked) { assert.deepEqual([...s.nwsReads].sort(), [BEACH, MARINE], 'both zones, once'); if (now < launch) checks++; else afloat++; }
    told.push(...news.map(e => [now, e.kind]));
    if (checked) lines.push([String(checks + afloat).padStart(3), local(now), now < launch ? `${((launch - now) / HOUR).toFixed(2)} h to launch` : 'out', `forecast ${Math.round((now - (s.built ?? Math.floor(now / (30 * MINUTE)) * 30 * MINUTE)) / MINUTE)} min old`,
      news.length ? `SENT ${news[0].kind}: ${s.stored('erin').status}; ${s.stored('erin').call.say.join('. ')}${s.stored('erin').warnings ? '; NWS ' + s.stored('erin').warnings.join(', ') : ''}` : 'checked, nothing new to say'].join(' | '));
  }
  if (process.env.TRIP_CLOCK_LOG) writeFileSync(process.env.TRIP_CLOCK_LOG, lines.join('\n') + '\n');
  assert.deepEqual(told.map(([now, kind]) => [local(now), kind]), story.map(([now, kind]) => [local(now), kind]));
  assert.equal(checks, 288); assert.equal(afloat, 29, 'every quarter hour from launch to the end, both included');
  assert.equal(s.pushes.length, story.length, 'one push for each');
});

test('two checks that overlap never send twice', async t => {
  const now = at('2027-02-10T12:00:00-08:00');
  let points = 0;
  // The first check stops ahead of each of its database calls in turn; a second one, a few seconds later, runs from start to end. In the second round
  // a new forecast came in between: 21 knots instead of 20, both over the limit.
  for (const second of [20, 21]) for (let stop = 0, stopped = true; stopped; stop++) {
    stopped = false;
    await t.test(`${second} kn, stop ${stop}`, async t => {
      const s = clock(t, now - TICK), {useBucket} = await import('../server/feeds.ts');
      s.trip('alice', '2027-02-12', 7, 13); await s.tick();
      s.pushes.length = 0; s.set(now); useBucket(s.env);
      let n = 0;
      const pause = async () => { if (n++ !== stop) return; stopped = true; s.wind = () => second; await checkOwnerTrips(s.env, 'alice', now + 5000); };
      const wrap = q => ({...q, bind(...a) { q.bind(...a); return this; }, first: async () => { await pause(); return q.first(); }, all: async () => { await pause(); return q.all(); }, run: async () => { await pause(); return q.run(); }});
      s.wind = () => 20;
      await checkOwnerTrips({...s.env, DB: {prepare: q => wrap(s.env.DB.prepare(q)), batch: async list => { await pause(); return s.env.DB.batch(list); }}}, 'alice', now);
      await s.tick(now + TICK);
      assert.equal(s.pushes.length, 1, 'the phone rings once');
      assert.equal(s.said('alice').filter(e => e.status === 'delivered').length, 2, 'the first result, and this change');
    });
    points++;
  }
  assert.ok(points > 12, `${points} stopping points`);
});

test('a check that crashes halfway is picked up by the next one', async t => {
  const now = at('2027-02-10T18:00:00-08:00');
  let points = 0, lost = 0;
  for (const [owner, date] of [['alice', '2027-02-12'], ['bob', '2027-02-11']]) for (let stop = 0, crashed = true; crashed; stop++) {
    crashed = false;
    await t.test(`${owner}, call ${stop}`, async t => {   // an ordinary change, and the day-before assessment
      const s = clock(t, now - TICK), DB = s.env.DB;
      s.trip(owner, date, 7, 13); await s.tick();
      s.pushes.length = 0; s.set(now); s.wind = () => 20;
      let n = 0;
      const live = () => { if (crashed || n++ === stop) { crashed = true; throw Error('the Worker stopped'); } };
      const wrap = q => ({...q, bind(...a) { q.bind(...a); return this; }, first: async () => { live(); return q.first(); }, all: async () => { live(); return q.all(); }, run: async () => { live(); return q.run(); }});
      s.queued.push({owner, slot: 'x'});
      await s.deliver({...s.env, DB: {prepare: q => wrap(DB.prepare(q)), batch: async list => { live(); return DB.batch(list); }}});
      s.queued.length = 0;   // its queue message is lost with it
      const open = s.sql.prepare("SELECT COUNT(*) AS n FROM delivery_receipts WHERE status='sending'").get().n;
      await s.tick(now + TICK); await s.tick(now + 2 * TICK); await s.tick(now + 3 * TICK);
      // A push whose answer was lost may have arrived. News is sent again half an hour later, as the same event, which a phone shows once. The day-before
      // message is not repeated: when it stays open, the next morning says it was missed. Every other stop is made good.
      if (open && owner === 'bob') { lost++; assert.ok(s.pushes.length <= 1); }
      else if (open) { lost++; assert.ok(s.pushes.length === 1 || s.pushes.length === 2); assert.equal(s.said(owner).at(-1).status, 'delivered'); }
      else assert.equal(s.pushes.length, 1, 'said once, at the next check');
      assert.equal(s.stored(owner).values.wind, 20);
    });
    points++;
  }
  assert.ok(points > 20 && lost <= 4, JSON.stringify({points, lost}));
});

for (const [name, date, opens, launch, eve, end] of [
  ['spring forward', '2027-03-14', '2027-03-11T14:00:00Z', '2027-03-14T14:00:00Z', '2027-03-14T02:00:00Z', '2027-03-14T20:00:00Z'],
  ['fall back', '2026-11-01', '2026-10-29T15:00:00Z', '2026-11-01T15:00:00Z', '2026-11-01T01:00:00Z', '2026-11-01T21:00:00Z'],
]) test(`the day the clocks change (${name}): 72 real hours, the evening before at 6 pm, and the trip's own last hour`, async t => {
  const s = clock(t, at(opens) - 2 * HOUR);
  s.trip('alice', date, 7, 13);
  assert.deepEqual(tripSpan(s.sql.prepare('SELECT * FROM trips').get(), 'America/Los_Angeles'), {launch: at(launch), end: at(end)});
  assert.equal(at(launch) - at(opens), WATCH_MS);
  await s.tick(at(opens) - TICK); assert.deepEqual(s.said('alice'), []);
  await s.tick(at(opens)); assert.deepEqual(s.said('alice').map(e => e.kind), ['initial']);
  await s.tick(at(eve) - TICK); assert.equal(s.said('alice').length, 1);
  await s.tick(at(eve)); assert.deepEqual(s.said('alice').map(e => e.kind), ['initial', 'final']);
  s.alerts[MARINE] = [notice('Gale Warning', MARINE, at(launch), at(end) + HOUR)];
  await s.tick(at(end)); assert.equal(s.said('alice').length, 3, 'the last check, at the end of the trip');
  s.alerts[MARINE].push(notice('Storm Warning', MARINE, at(launch), at(end) + HOUR));
  await s.tick(at(end) + TICK); assert.equal(s.said('alice').length, 3, 'and none after it');
});

test('out past 4 pm, when a new forecast no longer has the morning, is not "could not check"', async t => {
  const s = clock(t, at('2027-02-10T08:00:00-08:00')); s.trip('alice', '2027-02-10', 9, 18, {created_at: '2027-02-09T18:00:00.000Z'});
  await s.run(at('2027-02-10T18:00:00-08:00'));
  assert.deepEqual(s.said('alice').map(e => e.kind), ['missed-final'], 'nothing after the first message');
});

test('words that reached nobody are not "what was last sent": once push works again, the warning is told', async t => {
  const day = '2027-02-11', gale = notice('Gale Warning', MARINE, at(day + 'T05:00:00-08:00'), at(day + 'T20:00:00-08:00'));
  const s = clock(t, at('2027-02-10T17:30:00-08:00')); s.trip('alice', day, 7, 15, {created_at: '2027-02-09T18:00:00.000Z'});
  await s.tick(); assert.equal(s.stored('alice').status, 'within limits');
  s.alerts[MARINE] = [gale]; s.pushStatus = 500;
  await s.run(at(day + 'T06:00:00-08:00'));
  assert.deepEqual(s.said('alice').filter(e => /final/.test(e.kind)).map(e => [e.kind, e.status]), [['final', 'held'], ['missed-final', 'held']], 'the day-before message and its missed report both failed');
  s.pushStatus = 201; s.pushes.length = 0;
  await s.run(at(day + 'T09:00:00-08:00'));
  assert.equal(s.pushes.length, 1, 'once, not at every check');
  assert.equal(since(s.said('alice'), at(day + 'T00:00:00-08:00')).filter(e => e.kind === 'initial').length, 1, 'and the app lists it once, however often it was tried');
  const told = s.said('alice').at(-1); assert.equal(told.status, 'delivered'); assert.match(told.message, /\nNWS: Gale Warning\.\n/);
  assert.equal('unsent' in s.stored('alice'), false);
});

test('a day-before message that goes out late, on the trip\'s own day, is followed at once by what is new since', async t => {
  for (const gale of [true, false]) await t.test(gale ? 'a new warning' : 'nothing new', async t => {
    const s = clock(t, at('2027-02-11T23:45:00-08:00')); s.trip('alice', '2027-02-12', 7, 13, {created_at: '2027-02-09T18:00:00.000Z'});
    s.pushStatus = 503; await s.tick(); assert.deepEqual(s.said('alice').map(e => [e.kind, e.status]), [['final', 'pending']]);
    s.pushStatus = 201; s.pushes.length = 0;
    if (gale) s.alerts[MARINE] = [notice('Gale Warning', MARINE, at('2027-02-12T05:00:00-08:00'), at('2027-02-12T20:00:00-08:00'))];
    await s.tick(at('2027-02-12T00:00:00-08:00'));
    const said = s.said('alice');
    assert.deepEqual(said.map(e => [e.kind, e.status]), [['final', 'delivered'], ...gale ? [['retraction', 'delivered']] : []]);
    if (gale) assert.match(said[1].message, /\nNWS: Gale Warning\.\n/);
    assert.equal(s.pushes.length, gale ? 2 : 1); assert.equal('unsent' in s.stored('alice'), false);
    await s.run(at('2027-02-12T02:00:00-08:00')); assert.equal(s.pushes.length, gale ? 2 : 1, 'and not again');
  });
});

test('two checks at once and two phones: a phone never shows the old message after the new one', async t => {
  for (const later of [1000, 0]) await t.test(later ? 'a second later' : 'in the same millisecond', async t => {
    const now = at('2027-02-11T18:00:00-08:00'), s = clock(t, now - TICK), {useBucket} = await import('../server/feeds.ts');
    s.trip('alice', '2027-02-12', 7, 13); await s.tick();
    s.sql.exec("INSERT INTO subscriptions SELECT id||'-2',owner,endpoint||'-2',p256dh,auth,created_at FROM subscriptions");
    s.set(now); useBucket(s.env);
    // The evening message has reached one phone when a warning comes out and a second check runs from start to end.
    let claims = 0;
    const DB = {batch: list => s.env.DB.batch(list), prepare: query => { const q = s.env.DB.prepare(query), {run} = q;
      if (query.startsWith('INSERT OR IGNORE INTO delivery_receipts')) q.run = async function () {
        if (++claims === 2) { s.alerts[MARINE] = [notice('Gale Warning', MARINE, now, now + 24 * HOUR)]; await checkOwnerTrips(s.env, 'alice', now + later); }
        return run.call(q);
      }; return q; }};
    await checkOwnerTrips({...s.env, DB}, 'alice', now);
    assert.equal(claims, 2); assert.deepEqual(s.said('alice').map(e => [e.kind, e.status]), [['initial', 'delivered'], ['final', 'delivered'], ['retraction', 'delivered']]);
    const got = phone => s.sql.prepare("SELECT e.kind FROM delivery_receipts r JOIN alert_events e ON e.id=r.event_id WHERE r.subscription_id=? AND e.kind<>'initial' ORDER BY r.rowid").all(phone).map(r => r.kind);
    assert.deepEqual([got('sub-alice'), got('sub-alice-2')], [['final', 'retraction'], ['retraction']]);
    await s.run(now + 4 * TICK); assert.deepEqual([got('sub-alice'), got('sub-alice-2')], [['final', 'retraction'], ['retraction']], 'nor later');
  });
});

test('after a step back, a trip with a blank limit or a return the next day is checked, and never called within', async t => {
  // The trip form's version lets a limit be blank; its columns stay when its code is taken back.
  const blank = "ALTER TABLE trips ADD g real; UPDATE trips SET g=NULL; ALTER TABLE trips DROP COLUMN gust_limit; ALTER TABLE trips RENAME COLUMN g TO gust_limit";
  for (const [name, start, end, sql, words] of [['blank gust limit', 7, 13, blank, 'A limit is blank and was not judged'], ['overnight', 18, 5, '', 'Only the hours until midnight were checked'], ['neither', 7, 13, '', null]]) await t.test(name, async t => {
    const s = clock(t, at('2027-02-11T17:45:00-08:00')); s.trip('alice', '2027-02-12', start, end, {travel_mode: 'boat'}); if (sql) s.sql.exec(sql);
    await s.run(at('2027-02-11T19:00:00-08:00'));
    const said = s.said('alice'); assert.deepEqual(said.map(e => [e.kind, e.status]), [['initial', 'delivered'], ['final', 'delivered']]);
    for (const {message} of said) {
      assert.equal(/within limits|Within your/.test(message), words === null, message);
      if (words) { assert.ok(message.includes("We can't call this trip within your limits. ") && message.includes(words), message); assert.match(message, /Wind 5\.0 kt; gust 7\.0 kt/); }
    }
    s.wind = () => 40; await s.run(at('2027-02-11T21:00:00-08:00')); assert.match(s.said('alice').at(-1).message, /above limits/, 'over a limit that is set is still said');
  });
});

test('the last hour of a trip still ahead is not taken for overnight, and an overnight trip saved on the water is still not within', async t => {
  await t.test('an ordinary trip with a planned return at 13:30', async t => {
    const s = clock(t, at('2027-02-11T17:45:00-08:00')); s.trip('alice', '2027-02-12', 7, 13, {plan: JSON.stringify({window: {return_by: '13:30'}})});
    await s.run(at('2027-02-12T13:00:00-08:00')); const before = s.said('alice').length;
    // From 2 pm it blows and an advisory starts: after the trip, so none of its business.
    s.wind = e => e >= at('2027-02-12T14:00:00-08:00') ? 40 : 5; s.alerts[MARINE] = [notice('Gale Warning', MARINE, at('2027-02-12T14:00:00-08:00'), at('2027-02-12T23:00:00-08:00'))];
    await s.run(at('2027-02-12T13:45:00-08:00')); assert.equal(s.said('alice').length, before, s.said('alice').at(-1).message);
  });
  await t.test('overnight, saved after launch', async t => {
    const s = clock(t, at('2027-02-12T19:05:00-08:00')); s.trip('alice', '2027-02-12', 18, 5, {travel_mode: 'boat'});
    await s.run(at('2027-02-12T19:45:00-08:00')); const said = s.said('alice'); assert.ok(said.length > 0);
    for (const {message} of said) { assert.doesNotMatch(message, /within limits|Within your/); assert.ok(message.includes('Only the hours until midnight were checked'), message); }
  });
});

test('a message about missing chop that may have got out is tried again, not sent anew, when more of it goes missing', async t => {
  const s = clock(t, at('2027-02-10T18:00:00-08:00')); s.trip('alice', '2027-02-12', 7, 13, {boat_sea: 5}); await s.tick();
  let gone = []; const {RAW} = await import('../server/feeds.ts'), get = s.env.FEEDS.get;
  s.env.FEEDS.get = async k => { const file = await get.call(s.env.FEEDS, k); return file && {json: async () => { const v = structuredClone(await file.json());
    for (const m of Object.values(v?.forecast?.models ?? {})) for (const {hourly: h} of m.data) h.wind_wave_height = h.wind_wave_height.map((n, i) => gone.includes(new Date(h.time[i] * 1000 - 8 * HOUR).getUTCHours()) ? null : n);
    return v; }}; };
  s.pushStatus = 503; gone = [9]; await s.run(s.now + 2 * TICK);
  gone = [7, 8, 9, 10, 11, 12, 13]; await s.run(s.now + 2 * TICK);
  assert.deepEqual(s.said('alice').map(e => [e.kind, e.status]), [['initial', 'delivered'], ['update', 'pending']]);
  s.pushStatus = 201; await s.run(s.now + 4 * TICK);
  assert.deepEqual(s.said('alice').map(e => [e.kind, e.status]), [['initial', 'delivered'], ['update', 'delivered']]);
  // Told once: a third state of the same gap is no news.
  gone = [9, 10]; await s.run(s.now + 2 * TICK); assert.equal(s.said('alice').length, 2);
});

test('chop that goes over the limit while an older message about missing chop is still open is told by itself', async t => {
  for (const [name, chop, own] of [['over the limit', 1.6, true], ['half a foot more, still inside', .95 + .1, true], ['about the same', .7, false]]) await t.test(name, async t => {
    const s = clock(t, at('2027-02-10T18:00:00-08:00')); s.wind = () => 25; s.trip('alice', '2027-02-12', 7, 13, {boat_sea: 1.2}); await s.tick();
    let now = .5, gone = []; const get = s.env.FEEDS.get;
    s.env.FEEDS.get = async k => { const file = await get.call(s.env.FEEDS, k); return file && {json: async () => { const v = structuredClone(await file.json());
      for (const m of Object.values(v?.forecast?.models ?? {})) for (const {hourly: h} of m.data) h.wind_wave_height = h.time.map(e => gone.includes(new Date(e * 1000 - 8 * HOUR).getUTCHours()) ? null : now);
      return v; }}; };
    s.pushStatus = 503; gone = [9]; await s.run(s.now + 2 * TICK);
    assert.deepEqual(s.said('alice').map(e => [e.kind, e.status]), [['initial', 'delivered'], ['update', 'pending']]);
    s.pushStatus = 201; now = chop; await s.run(s.now + 4 * TICK);
    const said = s.said('alice'); assert.equal(said.length, own ? 3 : 2);
    assert.equal(said.at(-1).status, 'delivered'); assert.ok(said.at(-1).message.includes(`chop ${(own ? chop : .5).toFixed(1)} ft`), said.at(-1).message);
    await s.run(s.now + 4 * TICK); assert.equal(s.said('alice').length, said.length, 'and once');
  });
});

test('a chop reading that was never said is not what the next one is compared with', async t => {
  for (const [name, next, own] of [['higher', 2, true], ['half a foot under the 0.9 ft that was said', .4, true], ['near the 0.9 ft that was said, half a foot over the one before', 1, false]]) await t.test(name, async t => {
    const s = clock(t, at('2027-02-10T18:00:00-08:00')); s.trip('alice', '2027-02-12', 7, 13, {boat_sea: 2.6}); await s.tick();
    let chop = .5, gone = []; const all = [7, 8, 9, 10, 11, 12, 13], get = s.env.FEEDS.get;
    s.env.FEEDS.get = async k => { const file = await get.call(s.env.FEEDS, k); return file && {json: async () => { const v = structuredClone(await file.json());
      for (const m of Object.values(v?.forecast?.models ?? {})) for (const {hourly: h} of m.data) h.wind_wave_height = h.time.map(e => gone.includes(new Date(e * 1000 - 8 * HOUR).getUTCHours()) ? null : chop);
      return v; }}; };
    // 0.5 ft was said. A message with 0.9 ft for some hours is still open when every reading goes missing; then it gets out.
    s.pushStatus = 503; chop = .9; gone = [9]; await s.run(s.now + 2 * TICK);
    s.pushStatus = 201; gone = all; await s.run(s.now + 4 * TICK);
    assert.deepEqual(s.said('alice').map(e => [e.kind, e.status]), [['initial', 'delivered'], ['update', 'delivered']]); assert.match(s.said('alice')[1].message, /chop 0\.9 ft/);
    await s.run(s.now + 4 * TICK); assert.equal(s.said('alice').length, 2, 'the gap is told once');
    chop = next; gone = [9]; await s.run(s.now + 2 * TICK);
    assert.equal(s.said('alice').length, own ? 3 : 2); if (own) { assert.equal(s.said('alice')[2].kind, 'update'); assert.ok(s.said('alice')[2].message.includes(`chop ${next.toFixed(1)} ft`)); }
    await s.run(s.now + 4 * TICK); assert.equal(s.said('alice').length, own ? 3 : 2);
  });
});

test('a missed report that is read in the app is told: the next check does not start again', async t => {
  const day = '2027-02-11', s = clock(t, at('2027-02-10T17:30:00-08:00')); s.trip('alice', day, 7, 15, {created_at: '2027-02-09T18:00:00.000Z'});
  await s.tick(); s.alerts[MARINE] = [notice('Gale Warning', MARINE, at(day + 'T05:00:00-08:00'), at(day + 'T20:00:00-08:00'))]; s.pushStatus = 500;
  await s.run(at(day + 'T06:00:00-08:00'));
  const read = async kind => { const {id} = s.sql.prepare('SELECT id FROM alert_events WHERE kind=?').get(kind), app = new Hono(); app.use('*', async (c, next) => { c.set('owner', 'alice'); await next(); }); app.route('/', routes);
    assert.equal((await app.request('https://skippercast.test/api/events/ack', {method: 'POST', body: JSON.stringify({id}), headers: {'Content-Type': 'application/json'}}, s.env)).status, 200); };
  // The day-before message was reported as missed since: reading the old one is not reading the report.
  await read('final'); assert.equal(s.stored('alice').unsent, true);
  await read('missed-final'); assert.equal('unsent' in s.stored('alice'), false);
  s.pushStatus = 201; s.pushes.length = 0; await s.run(at(day + 'T09:00:00-08:00'));
  assert.equal(s.pushes.length, 0, 'nothing new to say');
});

test('a day-before message that went out, or stands in the app, is what was last sent', async t => {
  for (const phone of [true, false]) await t.test(phone ? 'by push' : 'in the app', async t => {
    const s = clock(t, at('2027-02-10T18:00:00-08:00')); s.trip('alice', '2027-02-11', 7, 13);
    if (!phone) s.sql.exec('DELETE FROM subscriptions');
    s.alerts[MARINE] = [notice('Gale Warning', MARINE, at('2027-02-11T05:00:00-08:00'), at('2027-02-11T20:00:00-08:00'))];
    await s.run(at('2027-02-11T09:00:00-08:00'));
    assert.deepEqual(s.said('alice').map(e => [e.kind, e.status]), [['final', phone ? 'delivered' : 'in-app']], 'said once');
    assert.equal('unsent' in s.stored('alice'), false);
  });
});

test('fall back, on the water at the second 1 am: the first 1 am is over and not judged', async t => {
  const second = at('2026-11-01T09:00:00Z'), s = clock(t, at('2026-11-01T06:00:00Z'));   // 11 pm the evening before
  s.trip('alice', '2026-11-01', 0, 5, {created_at: '2026-10-30T18:00:00.000Z'});
  await s.run(second - TICK); const before = s.said('alice').length;
  s.sea = e => e < second ? null : 2;   // a forecast built since no longer has the hours that are over
  await s.run(second + 3 * TICK);
  assert.equal(s.said('alice').length, before, 'no false "could not check"');
  s.sea = e => e < second + 2 * HOUR ? null : 2; await s.tick(second + HOUR);   // now an hour ahead is missing
  assert.equal(s.said('alice').length, before + 1); assert.match(s.said('alice').at(-1).message, COULD_NOT);
});

test('a phone that refuses is tried every half hour while the news is still true, and no more', async t => {
  const start = at('2027-02-10T09:00:00-08:00'), s = clock(t, start); s.trip('alice', '2027-02-12', 7, 13); s.pushStatus = 400;
  await s.run(start + 2 * HOUR);
  assert.equal(s.pushes.length, 5); assert.equal(s.said('alice').length, 1);
  s.pushStatus = 201; await s.run(start + 4 * HOUR);
  assert.equal(s.pushes.length, 6); assert.deepEqual(s.said('alice').map(e => e.status), ['delivered']);
});

test('could not check: an old model run, or alerts not read for an hour, each alone', async t => {
  const start = at('2027-02-10T09:00:00-08:00');
  await t.test('no model run under 36 hours old', async t => {
    const s = clock(t, start); s.trip('alice', '2027-02-12', 7, 13); await s.tick();
    assert.equal(s.stored('alice').status, 'within limits');
    s.runAge = 38; await s.tick(start + TICK);
    assert.match(s.said('alice').at(-1).message, COULD_NOT); assert.ok(s.stored('alice').call.blocks.includes('unchecked'));
  });
  await t.test('NWS does not answer', async t => {
    const s = clock(t, start); s.trip('alice', '2027-02-12', 7, 13); await s.tick();
    s.deaf.add(MARINE); s.set(start + TICK);
    await s.run(start + 45 * MINUTE); assert.equal(s.said('alice').length, 1, 'read 45 minutes ago');
    await s.tick(start + HOUR); assert.equal(s.said('alice').length, 2);
    assert.ok(s.stored('alice').issues.includes('Marine advisories unavailable')); assert.equal(s.stored('alice').call.result, null);
    assert.match(s.stored('alice').call.say[0], COULD_NOT);
    s.deaf.clear(); await s.tick(start + HOUR + TICK);
    assert.deepEqual([s.said('alice').length, s.stored('alice').status], [3, 'within limits'], 'and said again when it can be checked');
  });
  await t.test('NWS never answered', async t => {
    const s = clock(t, start); s.trip('alice', '2027-02-12', 7, 13); s.deaf.add(MARINE); await s.tick();
    assert.equal(s.stored('alice').status, 'unverified');
  });
});
