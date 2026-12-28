// K-03b: the Coast Guard's bar report is read on the clock, before the trips, and a new restriction is sent as a new NWS warning is. And several
// people share one queue message: one whose check fails is tried again alone. Clock, reports, phones and people are made up (helpers/trip-clock.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import {bars, clock, notice, D1_QUERIES, HOUR, MINUTE, TICK} from './helpers/trip-clock.mjs';
const {checkTrips} = await import('../server/trips.ts');
const {OWNERS_PER_MESSAGE, TRIES} = await import('../server/trip-queue.ts');
const {useBucket} = await import('../server/feeds.ts');

const at = text => Date.parse(text), MARINE = 'PZZ645', since = (list, from) => list.filter(e => e.at > from);
const both = words => `Recreational:${words} / Uninspected Passenger Vessels:${words}`, ALL = both('ALL'), NONE = ['No Restrictions', 'No Restrictions'];
const RESTRICTED = 'Coast Guard entrance restriction', HELD = /We can't call this trip within your limits/;

// Wednesday, February 10, 2027. At 6:30 pm Alice's day-before message is a day off, Bob has his, and Carol is out until 11 pm. Each of them once
// from Morro Bay and once, with "-psl", from Port San Luis.
const PEOPLE = ['alice', 'bob', 'carol'];
async function evening(t, feet = 26) {
  const s = clock(t, at('2027-02-10T17:30:00-08:00'));
  for (const [suffix, launch_point] of [['', 'morro-bay-public-launch'], ['-psl', 'port-san-luis-launch']]) {
    const more = {launch_point, boat_length_ft: feet};
    s.trip('alice' + suffix, '2027-02-12', 7, 13, more); s.trip('bob' + suffix, '2027-02-11', 7, 13, more); s.trip('carol' + suffix, '2027-02-10', 17, 23, {...more, created_at: '2027-02-09T18:00:00.000Z'});
  }
  await s.run(at('2027-02-10T18:30:00-08:00'));
  assert.deepEqual(PEOPLE.map(o => s.said(o).at(-1).kind), ['initial', 'final', 'missed-final']);
  for (const o of PEOPLE) assert.equal(s.stored(o).status, 'within limits', o);
  return s;
}
/** The next check, a quarter hour on: how many messages each of the three from Morro Bay got. */
async function next(s, file) { if (file !== undefined) s.bar = file; const from = s.now; await s.tick(from + TICK); return PEOPLE.map(o => since(s.said(o), from).length); }

test('a new restriction reaches a trip from Morro Bay at the next check: before the day-before message, after it, and on the water', async t => {
  const portSanLuis = [];
  for (const posted of [true, false]) await t.test(posted ? 'posted' : 'the same evening without it', async t => {
    const s = await evening(t), told = s.now;
    const steps = [
      ['Restricted', ALL, [1, 1, 1], 'new'],
      ['Restricted', ALL, [0, 0, 0], 'the same, with a later time'],
      ['Restricted', ALL, [0, 0, 0], 'the same, with other remarks', 'BREAKS 8 FT.'],
      ['USCG Station Temporarily Unmanned', both('UNK'), [0, 0, 0], 'unmanned'],
      ['Unknown', both('UNK'), [0, 0, 0], 'unknown'],
      ['Restricted', both('30FT'), [0, 0, 0], 'a length that still covers 26 ft'],
      [...NONE, [1, 0, 0], 'lifted: Alice gets each changed result until her day-before message; the others only bad news'],
      ['Closed', '', [1, 0, 0], 'again: the last message Bob and Carol got still carries one'],
    ];
    for (const [status, words, expected, name, remarks] of steps) {
      const got = await next(s, posted ? bars(s.now + MINUTE, status, words, remarks) : undefined);
      assert.deepEqual(got, posted ? expected : [0, 0, 0], name);
      if (posted && name === 'new') for (const o of PEOPLE) {
        const {message, status, at: when} = s.said(o).at(-1), stored = s.stored(o);
        assert.equal(status, 'delivered'); assert.ok(when - told <= 15 * MINUTE);
        assert.match(message.split('\n')[1], /^ENTRANCE: Coast Guard 6:31pm RESTRICTS all recreational boats at Morro Bay\.$/, 'first, in its own words');
        assert.match(message, HELD); assert.doesNotMatch(message, /within limits|Within your/); assert.deepEqual([stored.issues, stored.status, stored.call.blocks], [[RESTRICTED], 'unverified', ['coast-guard']]);
      }
    }
    if (posted) assert.match(s.said('alice').at(-1).message, /reports Morro Bay CLOSED/);
    portSanLuis.push(PEOPLE.map(o => [s.said(o + '-psl'), s.stored(o + '-psl')]));
    assert.equal(s.dead.length, 0);
  });
  assert.deepEqual(portSanLuis[0], portSanLuis[1], 'from Port San Luis every message and every stored result is the same');
  assert.deepEqual(portSanLuis[0].map(([said, stored]) => [said.length, 'entrance' in stored]), [[1, false], [2, false], [1, false]], 'and nothing after its ordinary messages');
});

test('a restriction that does not name the boat is no news; one that does is, also while there is no forecast', async t => {
  await t.test('by length', async t => {
    const s = await evening(t, 32);
    assert.deepEqual(await next(s, bars(s.now, 'Restricted', both('30FT'))), [0, 0, 0], '30 ft or less, and the boat is 32');
    assert.deepEqual(await next(s, bars(s.now, 'Restricted', both('36 FEET IN LENGTH OR LESS'))), [1, 1, 1]);
    assert.match(s.said('bob').at(-1).message, /RESTRICTS boats 36 ft or less at Morro Bay \(yours 32\)\./);
  });
  await t.test('no forecast', async t => {
    const s = await evening(t, 32); s.readable = false;
    assert.deepEqual(await next(s), [1, 1, 1], 'could not check'); assert.deepEqual(await next(s, bars(s.now, 'Restricted', ALL)), [1, 1, 1], 'the forecast is gone, the restriction is still sent');
  });
});

test('a saved trip stays held until a later report lifts the restriction', async t => {
  const start = at('2027-02-10T09:00:00-08:00'), s = clock(t, start), issued = start + MINUTE;
  s.trip('pat', '2027-02-12', 7, 13, {travel_mode: 'boat', launch_point: 'morro-bay-public-launch', boat_length_ft: 32});
  await s.tick();
  assert.equal(s.stored('pat').call.result, 'within');
  s.bar = bars(issued, 'Restricted', both('36 FT'));
  await s.tick(start + TICK);
  assert.deepEqual(s.stored('pat').call.blocks, ['coast-guard']);
  for (const report of [bars(issued, ...NONE), bars(issued, 'Restricted', both('26 FT')), bars(issued + 1000, 'Unknown', 'UNK')]) {
    s.bar = report;
    await s.tick(s.now + TICK);
    assert.equal(s.stored('pat').call.result, null);
    assert.equal(s.stored('pat').entrance.report.at, issued);
    assert.equal(s.said('pat').length, 2);
  }
  s.bar = bars(s.now, ...NONE);
  await s.tick(s.now + TICK);
  assert.equal(s.stored('pat').call.result, 'within');
  assert.deepEqual(s.said('pat').map(e => e.kind), ['initial', 'retraction', 'update']);
});

test('the file fails for 23 hours and for 24, and comes back', async t => {
  // The day-before message is at 6 pm on Thursday. Each time the file was last read, or is there again, and what that message may say.
  const thursday = at('2027-02-11T18:00:00-08:00');
  for (const [name, lastRead, back, blocks, kind, told] of [
    ['23 hours', thursday - 23 * HOUR, Infinity, [], 'none-yet-today', ['initial', 'final']],
    ['24 hours', thursday - 24 * HOUR, Infinity, ['coast-guard'], 'not-checked', ['initial', 'final']],
    ['back after 30 hours', thursday - 30 * HOUR, thursday, [], 'no-restrictions', ['initial', 'retraction', 'final']],
  ]) await t.test(name, async t => {
    const s = clock(t, thursday - 31 * HOUR);
    s.trip('alice', '2027-02-12', 7, 13);
    await s.run(thursday, now => { s.bar = now > lastRead && now < back ? null : undefined; });
    // 24 hours without the file take the result back, once. Fewer are not news.
    assert.deepEqual(s.said('alice').map(e => e.kind), told);
    if (blocks.length || told.length > 2) { const {message} = s.said('alice')[1]; assert.match(message, HELD); assert.match(message, /\nEntrance: not checked, call Harbor Patrol\.\n/); assert.doesNotMatch(message, /within limits/i); }
    assert.deepEqual([s.stored('alice').call.blocks, s.stored('alice').entrance.kind], [blocks, kind]);
    assert.equal(s.stored('alice').call.result, blocks.length ? null : 'within');
  });
  await t.test('a restriction from before stays, also when what is stored is lost', async t => {
    const s = await evening(t); await next(s, bars(s.now, 'Restricted', ALL)); s.bar = null;
    const from = s.now; await s.run(from + 25 * HOUR, now => { if (now === from + 2 * HOUR) s.sql.exec('DELETE FROM bar_reports'); });
    assert.deepEqual(since(s.said('alice'), from).map(e => e.kind), ['final'], 'never "within" again without a report that lifts it');
    assert.ok(s.stored('alice').issues.includes(RESTRICTED)); assert.match(s.said('alice').at(-1).message, HELD);
  });
});

test('one read a quarter hour, before the trips; a read that throws stops nothing', async t => {
  const start = at('2027-02-10T09:00:00-08:00');
  await t.test('once', async t => {
    const s = clock(t, start); await s.tick(); await s.tick(); assert.equal(s.barReads, 1, 'also with no trip, and once when the cron fires twice');
    for (let i = 0; i < 26; i++) s.trip('p' + String(i).padStart(2, '0'), '2027-02-12', 7, 13);
    useBucket(s.env); s.bar = bars(start, 'Restricted', ALL);
    const page = await checkTrips(s.env); assert.equal(s.barReads, 2, 'the check started by hand reads it on its first page');
    assert.match(s.said('p00')[0].message, /ENTRANCE/, 'before the trips');
    await checkTrips(s.env, page.next_cursor); assert.equal(s.barReads, 2);
  });
  for (const [name, broken] of [['the request fails', s => { s.bar = new Error('timed out'); }], ['the table is gone', s => { s.sql.exec('DROP TABLE bar_reports'); }]]) await t.test(name, async t => {
    const s = clock(t, start); s.trip('alice', '2027-02-12', 7, 13); s.trip('alice-psl', '2027-02-12', 7, 13, {launch_point: 'port-san-luis-launch'}); broken(s);
    await s.tick(); s.wind = () => 20; await s.tick(start + TICK);
    // A report never read holds a trip from Morro Bay from its first message on; there is no "within" to take back.
    for (const [o, second] of [['alice', 'update'], ['alice-psl', 'retraction']]) assert.deepEqual(s.said(o).map(e => [e.kind, e.status]), [['initial', 'delivered'], [second, 'delivered']], o);
    assert.match(s.said('alice')[0].message, HELD);
    useBucket(s.env); assert.equal((await checkTrips(s.env)).checked, 2, 'nor the check started by hand');
  });
});

/** `count` people with a trip and a phone each; the check of `failing` throws `times` times, with that person's name in the error. */
function crowd(t, count, failing, times) {
  const s = clock(t, at('2027-02-10T09:00:00-08:00')), names = Array.from({length: count}, (_, i) => 'person-' + String(i).padStart(2, '0')), checks = Object.fromEntries(names.map(n => [n, 0])), DB = s.env.DB;
  for (const n of names) s.trip(n, '2027-02-12', 7, 13);
  const prepare = query => { const q = DB.prepare(query), bind = q.bind; if (/^SELECT \*,.* FROM trips WHERE owner=\?/.test(query)) q.bind = function (...a) { checks[a[0]]++; if (a[0] === failing && times-- > 0) throw Error('no answer for ' + failing); return bind.apply(q, a); }; return q; };
  return {s, names, checks, env: {...s.env, DB: {prepare, batch: list => DB.batch(list)}}};
}
test('45 people, and the check of one throws: the others are checked once, that one again alone, and nobody gets two messages', async t => {
  for (const [name, times, tries] of [['once', 1, 2], ['every time', Infinity, TRIES]]) await t.test(name, async t => {
    const failing = 'person-17', {s, names, checks, env} = crowd(t, 45, failing, times);
    await s.tick();   // the first check of everyone, with nothing failing
    for (const n of names) assert.equal(s.said(n).length, 1);
    s.pushes.length = s.deliveries.length = s.runs.length = 0;
    s.wind = () => 20; s.set(s.now + TICK);      // news for all 45
    const slot = new Date(s.now).toISOString();
    for (let i = 0; i < 45; i += OWNERS_PER_MESSAGE) s.queued.push({owners: names.slice(i, i + OWNERS_PER_MESSAGE), slot});
    useBucket(env); await s.deliver(env);
    for (const n of names) assert.equal(checks[n], n === failing ? tries : 1, n);
    for (const n of names) assert.equal(s.pushes.filter(p => p.owner === n).length, n === failing && times > 1 ? 0 : 1, n);
    const again = s.deliveries.slice(Math.ceil(45 / OWNERS_PER_MESSAGE));
    assert.ok(again.length && again.every(m => m.owners.length === 1 && m.owners[0] === failing), JSON.stringify(again));
    assert.deepEqual(s.delays.filter(Boolean).slice(0, tries - 1), [30, 60, 90].slice(0, tries - 1), 'the waits a message of one has');
    assert.deepEqual(s.dead.map(m => m.owners), times > 1 ? [[failing]] : [], 'after the last try, to the dead-letter queue');
    assert.ok(s.logs.some(l => l.includes('Trip check failed'))); for (const l of s.logs) assert.doesNotMatch(l, /person-\d/, 'no log line names anyone');
  });
});

test('an alert zone that can\'t be stored once costs one person a second check, not everyone in the message', async t => {
  const {s, names, checks, env} = crowd(t, OWNERS_PER_MESSAGE, '', 0), {prepare} = env.DB; let fail = true;
  env.DB.prepare = query => { if (fail && query.startsWith('INSERT INTO job_state')) { fail = false; throw Error('busy'); } return prepare(query); };
  useBucket(env); s.queued.push({owners: names, slot: 'x'}); await s.deliver(env);
  assert.deepEqual(Object.values(checks), names.map((_, i) => i ? 1 : 2)); for (const n of names) assert.equal(s.pushes.filter(p => p.owner === n).length, 1, n);
});

test('a full message stays within the free plan\'s 50 D1 queries whatever the news is, and people with more trips are still each told once', async t => {
  const start = at('2027-02-10T09:00:00-08:00'), names = Array.from({length: OWNERS_PER_MESSAGE}, (_, i) => 'person-' + i), figures = {};
  const most = s => { const n = Math.max(...s.runs.filter(r => r.what === 'consumer').map(r => r.queries)); s.runs.length = 0; return n; };
  // Every one from the beach at another point, so each zone of the region is read: the most one run can need for four trips.
  const points = ['central', 'north', 'south', 'avila'];
  await t.test('one trip each', async t => {
    const s = clock(t, start - TICK);
    names.forEach((n, i) => s.trip(n, '2027-02-12', 7, 13, {travel_mode: 'kayak', point: points[i % 4]}));
    await s.tick(); figures['first check'] = most(s);
    await s.tick(start); figures['nothing new'] = most(s);
    s.wind = () => 20; await s.tick(start + TICK); figures['a worse forecast for all'] = most(s);
    s.alerts[MARINE] = [notice('Gale Warning', MARINE, start, start + 90 * HOUR)]; await s.tick(start + 2 * TICK); figures['a new warning for all'] = most(s);
    await s.tick(at('2027-02-11T18:00:00-08:00')); figures['day-before message'] = most(s);
    for (const n of names) assert.equal(s.pushes.filter(p => p.owner === n).length, 4, n);
  });
  await t.test('nothing went out the evening before', async t => {
    const late = clock(t, at('2027-02-12T06:00:00-08:00'));
    names.forEach((n, i) => late.trip(n, '2027-02-12', 7, 13, {travel_mode: 'kayak', point: points[i % 4], created_at: '2027-02-09T18:00:00.000Z'}));
    await late.tick(); figures['missed day-before message'] = most(late);
  });
  assert.ok(Object.values(figures).every(n => n <= D1_QUERIES), JSON.stringify(figures));
  assert.deepEqual(figures, {'first check': 39, 'nothing new': 15, 'a worse forecast for all': 39, 'a new warning for all': 39, 'day-before message': 39, 'missed day-before message': 34}, 'the figures docs/cloudflare.md gives');

  // More than one run can do: it stops before the limit, and the rest goes on in a new message.
  await t.test('three trips each', async t => {
    const big = clock(t, start); for (const n of names) { big.trip(n, '2027-02-12', 7, 13); for (const i of [1, 2]) big.sql.prepare("INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,created_at) SELECT id||?,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,created_at FROM trips WHERE id=?").run('-' + i, 'trip-' + n); }
    await big.tick();
    assert.ok(!big.logs.some(l => /Too many API requests|Trip check failed/.test(l))); assert.equal(big.dead.length, 0);
    assert.ok(big.runs.every(r => r.queries <= D1_QUERIES), JSON.stringify(big.runs));
    for (const n of names) assert.equal(big.pushes.filter(p => p.owner === n).length, 3, n + ': each trip once');
  });
});

/** `n` more trips for someone who has one. */
const more = (s, owner, n) => { for (let i = 1; i <= n; i++) s.sql.prepare("INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,created_at) SELECT id||?,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,created_at FROM trips WHERE id=?").run('-' + String(i).padStart(2, '0'), 'trip-' + owner); };
const told = (s, owner) => s.sql.prepare("SELECT trip_id, COUNT(*) AS n FROM alert_events WHERE owner=? AND status='delivered' GROUP BY trip_id ORDER BY trip_id").all(owner).map(r => r.n);
test('20 trips and five phones: every trip is told in the same quarter hour, each once on each phone, and whoever shares the message too', async t => {
  const start = at('2027-02-10T09:00:00-08:00'), s = clock(t, start);
  for (const n of ['amy', 'anna', 'zoe']) s.trip(n, '2027-02-12', 7, 13);
  more(s, 'anna', 19);
  for (let i = 1; i < 5; i++) s.sql.prepare("INSERT INTO subscriptions SELECT id||?,owner,endpoint||?,p256dh,auth,created_at FROM subscriptions WHERE id='sub-anna'").run('-' + i, '-' + i);
  await s.tick();
  assert.deepEqual(told(s, 'anna'), Array(20).fill(1)); for (const n of ['amy', 'zoe']) assert.deepEqual(told(s, n), [1]);
  const count = name => s.pushes.filter(p => p.owner === name).length;
  for (const phone of ['anna', 'anna-1', 'anna-2', 'anna-3', 'anna-4']) assert.equal(count(phone), 20, phone);
  assert.equal(count('amy'), 1); assert.equal(count('zoe'), 1);
  assert.ok(s.runs.every(r => r.queries <= D1_QUERIES), JSON.stringify(s.runs)); assert.equal(s.dead.length, 0);
  assert.ok(!s.logs.some(l => l.includes('Trip check failed')));
  s.pushes.length = 0; s.alerts[MARINE] = [notice('Gale Warning', MARINE, start, start + 90 * HOUR)]; await s.tick(start + TICK);
  assert.deepEqual(told(s, 'anna'), Array(20).fill(2), 'and so is a new warning'); assert.equal(s.pushes.length, 102);
  assert.ok(s.runs.every(r => r.queries <= D1_QUERIES), JSON.stringify(s.runs));
});

test('one trip that always fails does not keep the trips behind it from being checked', async t => {
  const s = clock(t, at('2027-02-10T09:00:00-08:00')); s.trip('anna', '2027-02-12', 7, 13); more(s, 'anna', 11);
  const {DB} = s.env, env = {...s.env, DB: {prepare: query => { const q = DB.prepare(query), bind = q.bind; q.bind = function (...a) { if (query.startsWith('SELECT e.* FROM alert_events') && a[1] === 'trip-anna-02') throw Error('broken'); return bind.apply(q, a); }; return q; }, batch: list => DB.batch(list)}};
  useBucket(env); s.queued.push({owners: ['anna'], slot: 'x'}); await s.deliver(env);
  assert.deepEqual(told(s, 'anna'), Array(11).fill(1)); assert.equal(s.pushes.length, 11);
  assert.deepEqual(s.dead.map(m => m.owners), [['anna']], 'the broken one ends in the dead-letter queue');
});

test('old messages that some phones missed never keep a new warning from going out', async t => {
  const start = at('2027-02-10T09:00:00-08:00'), s = clock(t, start); s.trip('anna', '2027-02-12', 7, 13);
  for (let i = 1; i < 5; i++) s.sql.prepare("INSERT INTO subscriptions SELECT id||?,owner,endpoint||?,p256dh,auth,created_at FROM subscriptions WHERE id='sub-anna'").run('-' + i, '-' + i);
  await s.tick();
  // Five told earlier today, each still due on four phones that answered 503.
  const row = s.sql.prepare('SELECT * FROM alert_events').get(), keys = Object.keys(row), {DB} = s.env;
  for (let i = 0; i < 5; i++) {
    const id = String(i).repeat(64); s.sql.prepare(`INSERT INTO alert_events(${keys}) VALUES(${keys.map(() => '?')})`).run(...Object.values({...row, id}));
    for (const [p, status, code] of [['', 'accepted', 201], ['-1', 'failed', 503], ['-2', 'failed', 503], ['-3', 'failed', 503], ['-4', 'failed', 503]]) {
      const key = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id + ':sub-anna' + p)))].map(b => b.toString(16).padStart(2, '0')).join('');
      s.sql.prepare('INSERT INTO delivery_receipts(id,event_id,subscription_id,status,attempt_at,http_status) VALUES(?,?,?,?,?,?)').run(key, id, 'sub-anna' + p, status, new Date(start).toISOString(), code);
    }
  }
  s.runs.length = 0; s.alerts[MARINE] = [notice('Gale Warning', MARINE, start, start + 90 * HOUR)]; await s.tick(start + TICK);
  assert.equal(s.said('anna').filter(e => /Gale Warning/.test(e.message) && e.status === 'delivered').length, 1, 'the new warning, at the first check');
  assert.ok(s.runs.every(r => r.queries <= D1_QUERIES), JSON.stringify(s.runs)); assert.ok(!s.logs.some(l => l.includes('Trip check failed')));
  await s.run(start + 6 * TICK); assert.ok(s.runs.every(r => r.queries <= D1_QUERIES), JSON.stringify(s.runs));
  assert.equal(s.sql.prepare("SELECT COUNT(DISTINCT event_id||subscription_id) AS n FROM delivery_receipts WHERE status='accepted' AND length(event_id)=64 AND event_id GLOB '[01234][01234][01234][01234]*'").get().n, 25, 'and the old ones follow');
});

test('the rest of a full run that can\'t be sent on is not lost: the message comes again, and nobody is told twice', async t => {
  const s = clock(t, at('2027-02-10T09:00:00-08:00')); s.trip('anna', '2027-02-12', 7, 13); more(s, 'anna', 11);
  let down = true; const env = {...s.env, TRIP_QUEUE: {sendBatch: async list => { if (down) { down = false; throw Error('queue is down'); } return s.env.TRIP_QUEUE.sendBatch(list); }}};
  useBucket(env); s.queued.push({owners: ['anna'], slot: 'x'}); await s.deliver(env);
  assert.deepEqual(told(s, 'anna'), Array(12).fill(1)); assert.equal(s.pushes.length, 12); assert.equal(s.dead.length, 0);
});

test('a day-before message that is tried again and then reported as missed, to five phones: no run passes the limit and no trip is left out', async t => {
  const s = clock(t, at('2027-02-11T23:45:00-08:00')), created_at = '2027-02-09T18:00:00.000Z';
  for (const n of ['amy', 'anna']) s.trip(n, '2027-02-12', 7, 13, {created_at});
  more(s, 'anna', 3); s.sql.exec(`UPDATE trips SET created_at='${created_at}'`);
  for (let i = 1; i < 5; i++) s.sql.prepare("INSERT INTO subscriptions SELECT id||?,owner,endpoint||?,p256dh,auth,created_at FROM subscriptions WHERE id='sub-anna'").run('-' + i, '-' + i);
  s.pushStatus = 503; await s.tick(); assert.equal(s.sql.prepare("SELECT COUNT(*) AS n FROM alert_events WHERE kind='final' AND status='pending'").get().n, 5);
  await s.tick(at('2027-02-12T00:00:00-08:00'));
  assert.equal(s.sql.prepare("SELECT COUNT(*) AS n FROM alert_events WHERE kind='missed-final'").get().n, 5, 'every trip, at the first check after midnight');
  assert.ok(s.runs.every(r => r.queries <= D1_QUERIES), JSON.stringify(s.runs)); assert.ok(!s.logs.some(l => l.includes('Trip check failed')));
  s.pushStatus = 201; await s.tick(at('2027-02-12T00:15:00-08:00'));
  assert.equal(s.sql.prepare("SELECT COUNT(*) AS n FROM alert_events WHERE kind='missed-final' AND status='delivered'").get().n, 5);
  assert.ok(s.runs.every(r => r.queries <= D1_QUERIES), JSON.stringify(s.runs));
});
