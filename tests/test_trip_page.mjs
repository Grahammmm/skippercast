// K-14, the trip page (GET /t/{id}): the real Worker app on a memory database, after the real 15-minute check has run on a simulated
// clock (tests/helpers/trip-clock.mjs). Made-up people, forecast, warnings, bar reports and buoy readings.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {bars, clock, HOUR, notice} from './helpers/trip-clock.mjs';

globalThis.SHELLS['/coast-readable.html'] = '/coast-readable.0123456789.html';
const {app} = await import('../server/app.ts');
const {tripPageLink} = await import('../server/trip-page.ts');
const {checkTrip} = await import('../server/trips.ts');
const {TRIP_TERMS} = await import('../web/trip-page-terms.ts');

/** The readable shell as the build writes it: attributes before href, and the stylesheet under assets/. */
const SHELL = readFileSync(new URL('../dist/coast-readable.html', import.meta.url), 'utf8').replace(/<link rel="stylesheet" href="[^"]*tokens\.css">\n/, '')
  .replace('<link rel="stylesheet" href="coast-readable.css">', '<link rel="stylesheet" crossorigin href="./assets/coast-readable.0123456789.css">').replace('<link rel="icon"', '<link  rel="icon"');
const at = text => Date.parse(text);
/** Friday noon Pacific, the day before the made-up trip of Saturday April 3, 6 am to 1 pm. */
const FRIDAY = at('2027-04-02T19:00:00Z'), DAY = '2027-04-03';
const ZONE = 'PZZ645', TICK = `__Host-sc_terms=${TRIP_TERMS.version}`;
/** Words that answer a trip against its limits. None may show before the tick. */
const ANSWERS = /WITHIN|CLOSE to|ABOVE|nears or passes|DENTRO de|CERCA de|POR ENCIMA|se acerca/;

const live = now => {
  const row = (ago, extra) => ({time: new Date(now - ago * HOUR).toISOString(), WSPD: null, GST: null, WVHT: null, DPD: null, WTMP: null, ...extra});
  return {schema_version: 1, region_id: 'morro-bay', generated_at: new Date(now).toISOString(), sources: {'buoy-46215': {status: 'ok', kind: 'observation', data: {station: '46215',
    units: {WSPD: 'm/s', GST: 'm/s', WVHT: 'm', DPD: 'sec', WTMP: 'degC'}, observations: [row(2, {WVHT: 9}), row(.5, {WVHT: 1.6, DPD: 8, WTMP: 14}), row(.1)]}}}};
};

/** A world with one trip of `owner`, checked once. */
async function world(t, extra = {}, {owner = 'pat', date = DAY, start = FRIDAY, hours = [6, 13], set = () => {}} = {}) {
  const s = clock(t, start);
  s.live = live(start);
  set(s);
  s.env.IDENTITY_PROVIDER = 'skippercast';
  s.env.ASSETS = {fetch: async () => new Response(SHELL)};
  s.trip(owner, date, hours[0], hours[1], extra);
  await s.tick();
  const id = (await tripPageLink(s.env, `trip-${owner}`)).split('/t/')[1];
  return Object.assign(s, {
    id, path: `/t/${id}`,
    async get(path = `/t/${id}`, headers = {}, method = 'GET') {
      const response = await app.fetch(new Request('https://skippercast.com' + path, {method, headers}), s.env);
      return {status: response.status, headers: response.headers, body: await response.text()};
    },
    async post(path, headers = {'Sec-Fetch-Site': 'same-origin', Origin: 'null'}, form = {}) {
      const response = await app.fetch(new Request('https://skippercast.com' + path, {method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded', ...headers},
        body: new URLSearchParams(form).toString()}), s.env);
      return {status: response.status, headers: response.headers, body: await response.text()};
    },
  });
}

/** A signed-in session, as server/auth.ts stores one. */
async function signIn(s, user, name = 'Made Up') {
  const token = user.padEnd(43, 'x').slice(0, 43), digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex');
  s.sql.prepare('INSERT OR IGNORE INTO users(id,created_at,display_name) VALUES(?,?,?)').run(user, new Date(s.now).toISOString(), name);
  s.sql.prepare('INSERT INTO sessions(id,user_id,created_at,expires_at) VALUES(?,?,?,?)').run(digest, user, new Date(s.now).toISOString(), Math.floor(s.now / 1000) + 30 * 86400);
  return `__Host-sc_session=${token}`;
}
/** Every row of every table: what "changes nothing" means. */
const everything = s => JSON.stringify(s.sql.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
  .filter(({name}) => name !== 'request_limits').map(({name}) => [name, s.sql.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
const trip = s => s.sql.prepare('SELECT enabled,status FROM trips').get();
const events = s => s.sql.prepare("SELECT kind,message,status FROM alert_events WHERE kind='stopped'").all().map(row => ({...row}));
const bare = headers => [...headers].filter(([name]) => name !== 'x-request-id');
const text = body => body.replace(/<[^>]*>/g, ' ').replaceAll('&#39;', "'").replaceAll('&quot;', '"').replace(/\s+/g, ' ');

test('Opened signed out, it shows the numbers, official warnings, the buoy and the data credits; the result appears only after the viewer ticks the terms', async t => {
  const s = await world(t);
  const page = await s.get();
  assert.equal(page.status, 200);
  const read = text(page.body);
  assert.match(read, /Sat, Apr 3 · 6 am to 1 pm Water: /);
  assert.match(read, /Last checked Fri, Apr 2, noon Pacific\./);
  assert.match(read, /No NWS warning or advisory was posted for this trip at the last check\./);
  assert.match(page.body, /<th scope="row">6 am<\/th><td>5<\/td><td>7<\/td><td>2\.0<br><span class="small">at 9 s<\/span><\/td><td>0\.5<\/td>/);
  assert.equal(page.body.match(/<th scope="row">/g).length, 8);
  // The newest reading that says anything: 1.6 m at 8 s, half an hour old. Not the older 9 m one, not the empty newer one.
  assert.match(read, /Latest buoy reading Seas 5\.2 ft at 8 s, water 57 °F\. Diablo Canyon, read Fri, Apr 2, 11:30 am Pacific\./);
  assert.match(read, /Data credits .*National Weather Service.*European Centre for Medium-Range Weather Forecasts \(ECMWF\)/);
  assert.match(read, /Coast Guard, Fri noon: no restrictions\./);
  assert.match(page.body, /sms:\?&amp;body=https%3A%2F%2Fskippercast\.com%2Ft%2F|sms:\?&body=https%3A%2F%2Fskippercast\.com%2Ft%2F/);
  assert.ok(page.body.includes(`readonly value="https://skippercast.com/t/${s.id}"`));
  assert.doesNotMatch(page.body, /<script/i);
  assert.doesNotMatch(page.body, ANSWERS);
  assert.match(read, /There is a result for this trip\. Tick the box to see it\./);
  assert.ok(page.body.includes(TRIP_TERMS.en.notice), 'the terms are marked as a stand-in');
  assert.match(page.body, /<input type="checkbox" name="terms" value="stand-in-1" required>/);
  // Kept by nobody else, found by no search engine, sent to nobody as a referrer.
  assert.equal(page.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(page.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  assert.equal(page.headers.get('Referrer-Policy'), 'no-referrer');
  assert.match(page.headers.get('Content-Security-Policy'), /form-action 'self'/);
  assert.match(page.body, /<meta name="robots" content="noindex,nofollow">/);
  assert.match(page.body, /<link rel="icon" href="\/app-icon\.svg">\n<link rel="stylesheet" href="\/assets\/coast-readable\.0123456789\.css">/);

  // Posted without the box ticked: nothing is remembered.
  const unticked = await s.post(`${s.path}/terms`);
  assert.deepEqual([unticked.status, unticked.headers.get('Location'), unticked.headers.get('Set-Cookie')], [303, `${s.path}?tick=1#result`, null]);
  assert.match(text((await s.get(`${s.path}?tick=1`)).body), /Tick the box first\./);
  const tick = await s.post(`${s.path}/terms`, undefined, {terms: TRIP_TERMS.version});
  assert.deepEqual([tick.status, tick.headers.get('Location')], [303, `${s.path}#result`]);
  assert.equal(tick.headers.get('Set-Cookie'), `${TICK}; Max-Age=31536000; Path=/; Secure; HttpOnly; SameSite=Lax`);
  const after = text((await s.get(s.path, {Cookie: TICK})).body);
  assert.match(after, /WITHIN your limits all trip Planning aid\. Check before you go: Read the NWS marine forecast/);
  // A tick on other words is not a tick on these.
  assert.doesNotMatch((await s.get(s.path, {Cookie: '__Host-sc_terms=older'})).body, ANSWERS);
});

test('before the tick the page is the same whatever the answer is, and shows what blocks it', async t => {
  for (const [name, set] of [['calm', () => {}], ['an advisory', s => { s.alerts[ZONE] = [notice('Small Craft Advisory', ZONE, FRIDAY, FRIDAY + 48 * HOUR)]; }], ['unchecked hours', s => { s.reach = 15; }]]) {
    await t.test(name, async t => {
      const s = await world(t, {}, {set});
      const pages = [];
      for (const limits of [[30, 40, 10], [1, 1, .5], [7, 9, 2.5]]) {
        s.sql.prepare('UPDATE trips SET wind_limit=?,gust_limit=?,sea_limit=?,last_assessment=NULL').run(...limits);
        pages.push((await s.get()).body);
      }
      assert.equal(pages[1], pages[0]);
      assert.equal(pages[2], pages[0]);
      assert.doesNotMatch(pages[0], ANSWERS);
      // The stored limits do change the answer once ticked.
      s.sql.exec('UPDATE trips SET wind_limit=1,gust_limit=1,sea_limit=.5,last_assessment=NULL');
      assert.match((await s.get(s.path, {Cookie: TICK})).body, /ABOVE your limits/);
    });
  }
});

test('signed out, before and after the tick, the raw page holds no spot, coordinate, name, boat, address, number, limit or account', async t => {
  const account = 'account-9911-aaaa', secrets = ['SECRETSPOT', '35.21122', '120.94455', 'SECRETNOTE', 'SECRETBOAT', 'pat@secret.example', '8055550199', 'Pat Secretname', account, 'trip-' + account,
    '13.37', '23.73', '7.77', 'morro-bay-launch', 'SECRETLEG', 'lingcod', '23 ft', 'yours', 'p256dh', 'fcm.googleapis'];
  const plan = JSON.stringify({spots: [{id: 'secretspot', name: 'SECRETSPOT', lat: 35.2112233, lon: -120.9445566, order: 0, notes: 'SECRETNOTE pat@secret.example +18055550199', depth_ft: null}],
    legs: [{from: 'SECRETLEG', to: 'secretspot', nm: 3, minutes: 20}], window: {depart: '06:00', return_by: '13:00', hours: []}, exports: []});
  const s = await world(t, {plan, launch_point: 'morro-bay-launch', boat_name: 'SECRETBOAT', boat_sea: 1.2, boat_wind: 1.1, boat_chop_period: 6, boat_length_ft: 23, wind_limit: 13.37, gust_limit: 23.73, sea_limit: 7.77,
    species: 'lingcod', targets: '["lingcod"]'}, {owner: account, set: s => { s.bar = bars(FRIDAY, 'Restrictions', '30 FT'); s.alerts[ZONE] = [notice('Gale Warning', ZONE, FRIDAY, FRIDAY + 48 * HOUR)]; }});
  await signIn(s, account, 'Pat Secretname');
  const tick = await s.post(`${s.path}/terms`, undefined, {terms: TRIP_TERMS.version});
  const pages = {page: await s.get(), ticked: await s.get(s.path, {Cookie: TICK}), spanish: await s.get(`${s.path}?lang=es`, {Cookie: TICK}), cancel: await s.get(`${s.path}/cancel`), tick,
    refused: await s.post(`${s.path}/cancel`), bot: await s.get(s.path, {'User-Agent': 'facebookexternalhit/1.1'}), wrong: await s.get('/t/AAAAAAAAAAAAAAAA')};
  assert.match(text(pages.page.body), /RESTRICTS boats 30 ft or less at Morro Bay\./);
  assert.match(pages.ticked.body, /We can&#39;t call this trip within your limits/);
  // The warning that blocks, and a broken database, leave nothing in a log line either.
  s.sql.exec('ALTER TABLE alert_events RENAME TO gone_away');
  s.sql.exec('ALTER TABLE job_state RENAME TO also_gone');
  const failed = await s.get(s.path, {Cookie: TICK});
  assert.equal(failed.status, 503);
  pages.failed = failed;
  for (const [name, {body, headers}] of Object.entries(pages)) {
    const all = body + JSON.stringify([...headers]);
    for (const secret of secrets) assert.ok(!all.includes(secret), `${name} holds ${secret}`);
  }
  for (const secret of [...secrets.filter(x => x !== 'lingcod'), s.id]) assert.ok(!s.logs.join('\n').includes(secret), `a log line holds ${secret}`);
  assert.ok(s.logs.includes('Trip page failed'));
  // A preview card says nothing of the trip.
  for (const tag of pages.bot.body.match(/<meta (?:property="og:|name="twitter:|name="description)[^>]*>|<title>[^<]*<\/title>/g)) assert.doesNotMatch(tag, /Apr|Morro|Estero|Gale|am to|\/t\//);
});

test('Closes the day after the trip', async t => {
  for (const [name, date, hours, last] of [
    ['a plain day', DAY, [6, 13], '2027-04-05T07:00:00Z'],
    ['the night the clocks go forward', '2027-03-13', [6, 13], '2027-03-15T07:00:00Z'],
    ['the night the clocks go back', '2026-10-31', [6, 13], '2026-11-02T08:00:00Z'],
    ['into summer time the day after', '2027-03-12', [6, 13], '2027-03-14T08:00:00Z'],
    ['a trip back the next morning', DAY, [20, 4], '2027-04-06T07:00:00Z'],
  ]) {
    await t.test(name, async t => {
      const s = await world(t, {}, {date, hours, start: at(date + 'T19:00:00Z') - 24 * HOUR});
      s.set(at(last) - 60000);
      assert.equal((await s.get()).status, 200, '11:59 pm');
      s.set(at(last));
      assert.equal((await s.get()).status, 404, 'midnight');
      assert.equal((await s.post(`${s.path}/terms`, undefined, {terms: TRIP_TERMS.version})).status, 404);
    });
  }
});

test('a wrong, closed and deleted id get the same plain page and the same code', async t => {
  const s = await world(t), seen = [];
  const answers = async path => [await s.get(path), await s.get(path + '/cancel'), await s.post(path + '/terms', undefined, {terms: TRIP_TERMS.version}), await s.post(path + '/cancel')]
    .map(r => [r.status, r.body, bare(r.headers)]);
  seen.push(await answers('/t/AAAAAAAAAAAAAAAA'), await answers('/t/1'), await answers('/t/trip-pat'));
  s.set(at('2027-04-09T19:00:00Z'));
  seen.push(await answers(s.path));
  s.set(FRIDAY);
  assert.equal((await s.get()).status, 200);
  s.sql.exec('DELETE FROM trips WHERE 1');
  seen.push(await answers(s.path));
  for (const other of seen.slice(1)) assert.deepEqual(other, seen[0]);
  assert.equal(seen[0][0][0], 404);
  assert.match(seen[0][0][1], /This link is wrong, or the page has closed\./);
});

test('the id is long, random, its own, and kept once made', async t => {
  const s = await world(t);
  assert.match(s.id, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(await tripPageLink(s.env, 'trip-pat'), `https://skippercast.com/t/${s.id}`);
  s.trip('sam', DAY, 6, 13);
  const other = (await tripPageLink(s.env, 'trip-sam')).split('/t/')[1];
  assert.notEqual(other, s.id);
  assert.ok(![s.id, other].some(id => id.includes('pat') || id.includes('sam') || id.includes('trip')));
  assert.equal(await tripPageLink(s.env, 'no-such-trip'), null);
});

test("Opening it never cancels a trip; the owner's cancel asks first", async t => {
  const s = await world(t), owner = await signIn(s, 'pat'), other = await signIn(s, 'sam');
  const before = everything(s), reads = [s.nwsReads.length, s.barReads];
  const same = {'Sec-Fetch-Site': 'same-origin', Origin: 'null'};
  for (const headers of [{}, {Cookie: owner}, {'User-Agent': 'facebookexternalhit/1.1'}, {'User-Agent': 'Twitterbot/1.0'}, {Cookie: owner, 'Sec-Purpose': 'prefetch'}, {Cookie: owner, Purpose: 'prefetch'},
    {Cookie: owner, 'Sec-Fetch-Site': 'cross-site'}]) {
    for (const path of [s.path, `${s.path}/cancel`]) for (const method of ['GET', 'HEAD']) await s.get(path, headers, method);
  }
  assert.equal((await s.get(s.path, {}, 'HEAD')).body, '');
  // Every POST that is not the owner's own button.
  for (const [name, headers, status] of [
    ['cross-site', {Cookie: owner, 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.example'}, 403],
    ['cross-site naming our origin', {Cookie: owner, 'Sec-Fetch-Site': 'cross-site', Origin: 'https://skippercast.com'}, 403],
    ['a sister host', {Cookie: owner, 'Sec-Fetch-Site': 'same-site'}, 403],
    ['no word on where from', {Cookie: owner}, 403],
    ['an old browser on another site', {Cookie: owner, Origin: 'https://evil.example'}, 403],
    ['signed out', same, 403],
    ['signed in as someone else', {...same, Cookie: other}, 403],
  ]) assert.equal((await s.post(`${s.path}/cancel`, headers)).status, status, name);
  assert.equal((await s.post(`${s.path}/terms`, {'Sec-Fetch-Site': 'cross-site'}, {terms: TRIP_TERMS.version})).headers.get('Set-Cookie'), null);
  assert.equal(everything(s), before, 'nothing changed');
  assert.deepEqual([s.nwsReads.length, s.barReads], reads, 'a view asks nobody anything');

  // Only the owner is offered it, and it asks first.
  assert.match((await s.get(s.path, {Cookie: owner})).body, new RegExp(`href="${s.path}/cancel">Stop watching this trip`));
  for (const headers of [{}, {Cookie: other}]) {
    assert.doesNotMatch((await s.get(s.path, headers)).body, /cancel/);
    const asked = await s.get(`${s.path}/cancel`, headers);
    assert.deepEqual([asked.status, asked.headers.get('Location')], [303, s.path]);
  }
  assert.match((await s.get()).body, /Sign in to SkipperCast to stop watching it\./);
  const ask = await s.get(`${s.path}/cancel`, {Cookie: owner});
  assert.equal(ask.status, 200);
  assert.match(ask.body, new RegExp(`<form method="post" action="${s.path}/cancel"><button type="submit">Yes, stop watching</button>`));
  assert.equal(trip(s).enabled, 1);

  const done = await s.post(`${s.path}/cancel`, {...same, Cookie: owner});
  assert.deepEqual([done.status, done.headers.get('Location')], [303, s.path]);
  assert.deepEqual({...trip(s)}, {enabled: 0, status: 'cancelled'});
  assert.deepEqual(events(s).map(({kind, status}) => [kind, status]), [['stopped', 'pending']]);
  assert.match(events(s)[0].message, /^We've stopped watching Sat, Apr 3, off [A-Z][^,]+, 6am-1pm\.$/);
  await s.post(`${s.path}/cancel`, {...same, Cookie: owner});
  assert.equal(events(s).length, 1, 'once');
  const stopped = text((await s.get(s.path, {Cookie: `${owner}; ${TICK}`})).body);
  assert.match(stopped, /We've stopped watching this trip It isn't checked any more\./);
  assert.doesNotMatch(stopped, /WITHIN|Forecast for each hour|Stop watching this trip/);
  // No check looks at it again.
  const told = s.said('pat').length;
  s.wind = () => 30;
  await s.run(s.now + HOUR);
  assert.equal(s.said('pat').length, told);
});

test('removing a trip that is still ahead in the app leaves the same record; removing a past one does not', async t => {
  const s = await world(t), owner = await signIn(s, 'pat');
  s.trip('old', '2027-03-20', 6, 13);
  s.sql.prepare("UPDATE trips SET owner='pat' WHERE id='trip-old'").run();
  const remove = id => app.fetch(new Request('https://skippercast.com/api/trips', {method: 'DELETE', headers: {Cookie: owner, Origin: 'https://skippercast.com', 'Content-Type': 'application/json'}, body: JSON.stringify({id})}), s.env);
  assert.equal((await remove('trip-old')).status, 200);
  assert.deepEqual(events(s), []);
  assert.equal((await remove('trip-pat')).status, 200);
  assert.equal(events(s).length, 1);
  assert.equal(s.sql.prepare('SELECT COUNT(*) n FROM trips').get().n, 0);
  const list = await (await app.fetch(new Request('https://skippercast.com/api/trips', {headers: {Cookie: owner}}), s.env)).json();
  assert.ok(list.events.every(event => event.kind !== 'stopped'), 'the record is for sending, not a check to show');
});

test('every kind of block is said to everyone, and no result says "within" or "close"', async t => {
  const cases = [
    ['an NWS advisory', {}, s => { s.alerts[ZONE] = [notice('Small Craft Advisory', ZONE, FRIDAY + 18 * HOUR, FRIDAY + 26 * HOUR)]; }, /Official warnings Small Craft Advisory from Sat, Apr 3, 6 am until Sat, Apr 3, 2 pm/],
    ['every boat restricted', {boat_length_ft: 40}, s => { s.bar = bars(FRIDAY - HOUR, 'Restrictions', 'ALL'); }, /Coast Guard, Fri 11 am: RESTRICTS all recreational boats at Morro Bay\./],
    ['the bar closed', {}, s => { s.bar = bars(FRIDAY - HOUR, 'Closed', ''); }, /Coast Guard, Fri 11 am: reports Morro Bay CLOSED\./],
    ['a length we cannot read', {}, s => { s.bar = bars(FRIDAY - HOUR, 'Restrictions', 'SMALL CRAFT'); }, /We can't read which, so we count every boat\./],
    ['our own estimate reads hazardous', {}, s => { s.sea = () => 16; }, /Our estimate reads hazardous at Morro Bay at 6 am\. Ask Harbor Patrol or VHF 16\./],
    ['the bar file out for a day', {}, s => { s.bar = null; }, /Entrance: not checked, call Harbor Patrol\./],
    ['hours neither model reaches', {}, s => { s.reach = 15; }, /Not checked: \d+ am|Not checked: /],
  ];
  for (const [name, extra, set, says] of cases) {
    await t.test(name, async t => {
      const s = await world(t, extra, {set});
      const out = text((await s.get()).body), ticked = text((await s.get(s.path, {Cookie: TICK})).body);
      assert.match(out, says);
      assert.match(out, /We can't call this trip within your limits\./);
      assert.doesNotMatch(out, ANSWERS);
      assert.match(ticked, /We can't call this trip within your limits/);
      assert.doesNotMatch(ticked, /WITHIN your|CLOSE to/);
    });
  }
  await t.test('NWS not read for over an hour', async t => {
    const s = await world(t);
    s.set(FRIDAY + 2 * HOUR);
    const out = text((await s.get()).body);
    assert.match(out, /Last checked Fri, Apr 2, noon Pacific\./);
    assert.match(out, /Could not check NWS alerts: no full reading in the last hour\./);
    assert.doesNotMatch(out, /No NWS warning or advisory was posted/);
    assert.match(out, /We can't call this trip within your limits\./);
  });
  await t.test('a forecast that cannot be read', async t => {
    const s = await world(t);
    s.readable = false;
    const out = text((await s.get()).body);
    assert.match(out, /Could not check the forecast\./);
    assert.match(out, /No forecast for this day yet\./);
    assert.match(text((await s.get(s.path, {Cookie: TICK})).body), /said: WITHIN your limits all trip\. The result has changed since\. (?!.*(?:WITHIN your|CLOSE to)).*We can't call this trip/);
  });
  await t.test('a kayak trip has numbers and warnings only', async t => {
    const s = await world(t, {travel_mode: 'kayak'});
    for (const headers of [{}, {Cookie: TICK}]) {
      const page = await s.get(s.path, headers);
      assert.match(text(page.body), /We aren't checking your limits, or surf at your launch\./);
      assert.match(page.body, /<th scope="row">6 am/);
      assert.doesNotMatch(page.body, ANSWERS);
      assert.doesNotMatch(page.body, /<form|result for this trip|We can&#39;t call/);
    }
  });
  await t.test('a shore trip gets no entrance line', async t => {
    const s = await world(t, {travel_mode: 'shore'}, {set: s => { s.bar = bars(FRIDAY, 'Restrictions', 'ALL'); }});
    const out = text((await s.get()).body);
    assert.doesNotMatch(out, /Morro Bay entrance|Coast Guard .* RESTRICTS/);
    assert.match(out, /We aren't checking your limits\./);
  });
  await t.test('a blank limit is named with the result, and only there', async t => {
    const s = await world(t);
    // K-07 lets a limit be blank; this base's columns still refuse null, so a value that is not a number stands for it.
    s.sql.exec("UPDATE trips SET gust_limit=''");
    assert.doesNotMatch((await s.get()).body, /no limit set/);
    assert.match(text((await s.get(s.path, {Cookie: TICK})).body), /Not judged, no limit set: gusts\./);
  });
});

test('the season: closed, not confirmed, and open when reviewed', async t => {
  const rules = windows => ({regulations: {reviewed_at: '2027-03-25T19:00:00Z', valid_from: '2027-01-01', valid_through: '2027-12-31', checks: {}, sources: {},
    species: {lingcod: {windows, source_ids: []}, rockfish: {windows, source_ids: []}}}});
  for (const [name, daily, says] of [
    ['closed', rules([]), /Season rules Season closed Outside the reviewed species season/],
    ['not confirmed', {}, /Season rules Season NOT CONFIRMED No rules for the trip date yet/],
    ['open', rules([{start: '2027-04-01', end: '2027-12-31'}]), /Rules: open when reviewed Thu, Mar 25, check CDFW\./],
  ]) {
    await t.test(name, async t => {
      const s = await world(t, {}, {set: s => { s.daily = daily; }});
      assert.match(text((await s.get()).body), says);
    });
  }
});

test('a call that was "within" and no longer is, is said withdrawn to who has ticked', async t => {
  const s = await world(t);
  s.alerts[ZONE] = [notice('Small Craft Advisory', ZONE, FRIDAY + 18 * HOUR, FRIDAY + 26 * HOUR)];
  await s.run(s.now + HOUR / 2);
  const ticked = text((await s.get(s.path, {Cookie: TICK})).body);
  assert.match(ticked, /Small Craft Advisory.*The earlier "within your limits" call is withdrawn\./);
  assert.doesNotMatch((await s.get()).body, /withdrawn/);
});

test('before 72 hours, out on the water, and after the trip', async t => {
  await t.test('too early to check: numbers if the models reach, no result', async t => {
    const s = await world(t, {}, {date: '2027-04-09'});
    const page = await s.get(s.path, {Cookie: TICK});
    assert.match(text(page.body), /We start checking this trip 72 hours before launch\. Nothing is sent before then\./);
    assert.match(text(page.body), /No forecast for this day yet\.|Forecast for each hour/);
    assert.doesNotMatch(page.body, ANSWERS);
    assert.doesNotMatch(page.body, /<form|Could not check/);
  });
  await t.test('out on the water: the hours still ahead', async t => {
    const s = await world(t);
    await s.run(at('2027-04-03T17:00:00Z'));
    const page = await s.get();
    assert.equal(page.body.match(/<th scope="row">/g).length, 4);
    assert.match(page.body, /<th scope="row">10 am/);
  });
  await t.test('after the trip: what we last sent, the answer still behind the tick', async t => {
    const s = await world(t);
    await s.run(at('2027-04-03T17:00:00Z'));
    s.set(at('2027-04-04T02:00:00Z'));
    const out = await s.get(), ticked = text((await s.get(s.path, {Cookie: TICK})).body);
    assert.match(text(out.body), /This trip is over\. We have stopped checking it\./);
    // When the last message went out, and with which numbers, can depend on the limits.
    assert.doesNotMatch(text(out.body), /last sent|Last checked|Highest forecast/);
    assert.doesNotMatch(out.body, ANSWERS);
    assert.match(ticked, /What we last sent, .* WITHIN your limits all trip Highest forecast then: wind 5 kt, gusts 7 kt, seas 2\.0 ft\./);
    assert.doesNotMatch(ticked, /Stop watching|Official warnings/);
  });
});

test('a trip saved before the new fields still has its page', async t => {
  const s = await world(t);
  s.sql.prepare('UPDATE trips SET plan=NULL,launch_point=NULL,targets=NULL,boat_name=NULL,boat_sea=NULL,boat_length_ft=NULL,travel_mode=NULL,updated_at=NULL,last_assessment=?')
    .run(JSON.stringify({status: 'within limits', legal: 'reviewed season', values: {wind: 5, gust: 7, sea: 2, chop: .5}, issues: [], checked_at: new Date(FRIDAY).toISOString(), runs: {}}));
  assert.equal((await s.get()).status, 200);
  assert.match((await s.get(s.path, {Cookie: TICK})).body, /WITHIN your limits all trip/);
  s.set(at('2027-04-04T02:00:00Z'));
  assert.equal((await s.get(s.path, {Cookie: TICK})).status, 200);
  s.sql.exec("UPDATE trips SET last_assessment='not json'");
  assert.equal((await s.get()).status, 200);
});

test('in Spanish when the phone asks for it, or the address does', async t => {
  const s = await world(t);
  const page = await s.get(s.path, {'Accept-Language': 'es-US,es;q=0.9'});
  assert.equal(page.headers.get('Content-Language'), 'es');
  assert.match(text(page.body), /Avisos oficiales .* Pronóstico hora por hora .* Última lectura de la boya/);
  assert.ok(page.body.includes(TRIP_TERMS.es.notice));
  assert.doesNotMatch(page.body, ANSWERS);
  assert.match(text((await s.get(`${s.path}?lang=es`, {Cookie: TICK})).body), /DENTRO de tus límites todo el viaje/);
  assert.equal((await s.post(`${s.path}/terms?lang=es`, undefined, {terms: TRIP_TERMS.version})).headers.get('Location'), `${s.path}?lang=es#result`);
  assert.match((await s.get('/t/AAAAAAAAAAAAAAAA', {'Accept-Language': 'es'})).body, /Aquí no hay ninguna página de viaje/);
});

/** Runs `act` once, just before the server sends the `nth` write that matches: what another request does in between. */
function justBefore(s, pattern, act, nth = 1) {
  const {prepare, batch} = s.env.DB;
  let left = nth;
  const due = async list => { if (left && list.some(q => pattern.test(q.query)) && !--left) await act(); };
  s.env.DB.prepare = query => { const q = prepare(query), run = q.run; q.run = async () => { await due([q]); return run.call(q); }; return q; };
  s.env.DB.batch = async list => { await due(list); return batch(list); };
  return () => left === 0;
}
const secondPhone = s => s.sql.exec("INSERT INTO subscriptions(id,owner,endpoint,p256dh,auth,created_at) SELECT 'sub-pat-2',owner,endpoint||'-2',p256dh,auth,created_at FROM subscriptions WHERE id='sub-pat'");
const FRIDAY_6PM = at('2027-04-03T01:00:00Z');

test('a result that is not what the last message said stands beside that message, better or worse, in both languages', async t => {
  const ticked = async (s, query = '') => text((await s.get(s.path + query, {Cookie: TICK})).body);
  await t.test('better after the evening message: nothing is sent, and the page says both', async t => {
    const s = await world(t, {}, {set: s => { s.wind = () => 15; }});
    await s.run(FRIDAY_6PM);
    assert.match(await ticked(s), /Result against the trip limits ABOVE your limits from about 6 am/, 'the same answer is said once');
    const sent = s.said('pat').length;
    s.wind = () => 5;
    await s.run(FRIDAY_6PM + HOUR);
    assert.equal(s.said('pat').length, sent, 'no new alert');
    assert.match(await ticked(s), /Result against the trip limits Our last message, Fri 6 pm, said: ABOVE your limits from about 6 am\. The result has changed since\. WITHIN your limits all trip/);
    assert.match(await ticked(s, '?lang=es'), /Nuestro último mensaje, vie 6 p\. m\., decía: POR ENCIMA de tus límites desde aprox\. 6 a\. m\. El resultado ha cambiado desde entonces\. DENTRO de tus límites todo el viaje/);
    const before = await s.get();
    assert.doesNotMatch(before.body, ANSWERS);
    assert.doesNotMatch(before.body, /last message|has changed/);
  });
  await t.test('worse, before the next check has sent it', async t => {
    const s = await world(t);
    s.wind = () => 15;
    assert.match(await ticked(s), /Our last message, Fri noon, said: WITHIN your limits all trip\. The result has changed since\. ABOVE your limits from about 6 am/);
  });
  await t.test('an evening message that reached nobody is not the last message', async t => {
    const s = await world(t, {}, {set: s => { s.wind = () => 15; }});
    s.wind = () => 5; s.pushStatus = 503;
    await s.tick(FRIDAY_6PM);
    assert.equal(s.stored('pat').unsent, true);
    assert.match(await ticked(s), /Our last message, Fri noon, said: ABOVE your limits from about 6 am\. The result has changed since\. WITHIN/);
    s.pushStatus = 201;
    await s.tick(FRIDAY_6PM + HOUR / 4);
    assert.deepEqual(['unsent' in s.stored('pat'), 'before' in s.stored('pat')], [false, false]);
    assert.doesNotMatch(await ticked(s), /Our last message/);
  });
});

test('a check that is under way sends nothing once the trip is stopped, switched off or removed; the stopped record still goes out', async t => {
  const stops = {
    'stopped on the page': async (s, owner) => assert.equal((await s.post(`${s.path}/cancel`, {'Sec-Fetch-Site': 'same-origin', Origin: 'null', Cookie: owner})).status, 303),
    'removed in the app': async (s, owner) => assert.equal((await app.fetch(new Request('https://skippercast.com/api/trips', {method: 'DELETE', headers: {Cookie: owner, Origin: 'https://skippercast.com', 'Content-Type': 'application/json'}, body: JSON.stringify({id: 'trip-pat'})}), s.env)).status, 200),
    'switched off': async s => s.sql.exec('UPDATE trips SET enabled=0'),
  };
  const gale = s => { s.alerts[ZONE] = [notice('Gale Warning', ZONE, FRIDAY, FRIDAY + 48 * HOUR)]; };
  /** Each way an event is made: when the check runs, and what happened before it. */
  const checks = {
    'the first message': {options: {start: FRIDAY - 72 * HOUR}, when: FRIDAY},
    'news': {when: FRIDAY + HOUR / 4, set: gale},
    'the evening message': {when: FRIDAY_6PM},
    'the report that it was missed': {when: at('2027-04-03T12:00:00Z')},
    'news that is tried again': {when: FRIDAY + HOUR, pattern: /SET status='pending'/, async set(s) { gale(s); s.pushStatus = 400; await s.tick(FRIDAY + HOUR / 4); s.pushStatus = 201; }},
  };
  const kinds = s => s.said('pat').filter(e => e.kind !== 'stopped').map(e => [e.kind, e.status, e.created_at]);
  for (const [check, {options, when, set, pattern = /INSERT OR IGNORE INTO alert_events/}] of Object.entries(checks)) {
    const ready = async t => { const s = await world(t, {}, options), owner = await signIn(s, 'pat'); await set?.(s); return {s, owner}; };
    await t.test(`${check}: sent when nobody stops it`, async t => {
      const {s} = await ready(t), pushes = s.pushes.length;
      await s.tick(when);
      assert.equal(s.pushes.length, pushes + 1);
    });
    for (const [stop, act] of Object.entries(stops)) await t.test(`${check}, ${stop} between the read and the write`, async t => {
      const {s, owner} = await ready(t), pushes = s.pushes.length, before = kinds(s);
      const ran = justBefore(s, pattern, () => act(s, owner));
      await s.tick(when);
      assert.ok(ran(), 'the stop came in between');
      assert.equal(s.pushes.length, pushes);
      assert.deepEqual(kinds(s), stop === 'removed in the app' ? [] : before);
      assert.deepEqual(events(s).map(e => e.status), stop === 'switched off' ? [] : ['pending']);
      assert.deepEqual(s.dead, [], 'the check itself did not fail');
    });
  }
  for (const [stop, act] of Object.entries(stops)) await t.test(`between two phones, ${stop}`, async t => {
    const s = await world(t), owner = await signIn(s, 'pat');
    secondPhone(s); gale(s);
    const pushes = s.pushes.length, ran = justBefore(s, /INSERT OR IGNORE INTO delivery_receipts/, () => act(s, owner), 2);
    await s.tick(FRIDAY + HOUR / 4);
    assert.ok(ran());
    assert.equal(s.pushes.length, pushes + 1, 'the first phone had it, the second does not get it');
    assert.deepEqual(s.dead, []);
  });
  await t.test('a phone that failed is tried again for a stopped record, never for another message', async t => {
    const s = await world(t), row = s.sql.prepare('SELECT * FROM trips').get();
    await signIn(s, 'pat').then(owner => stops['stopped on the page'](s, owner));
    s.sql.exec("DELETE FROM delivery_receipts; UPDATE alert_events SET status='delivered'");
    for (const {id} of s.sql.prepare('SELECT id FROM alert_events').all()) s.sql.prepare("INSERT INTO delivery_receipts(id,event_id,subscription_id,status,attempt_at,http_status) VALUES(?,?,'sub-pat','failed',?,503)")
      .run(createHash('sha256').update(id + ':sub-pat').digest('hex'), id, new Date(s.now).toISOString());
    const pushes = s.pushes.length;
    await checkTrip(s.env, row, s.now, new Map());
    assert.equal(s.pushes.length, pushes + 1);
    assert.deepEqual(s.sql.prepare("SELECT e.kind FROM delivery_receipts r JOIN alert_events e ON e.id=r.event_id WHERE r.status='accepted'").all().map(r => r.kind), ['stopped']);
  });
});

test('outside the result the page is the same whatever the boat, the limits and the launch are, before and after the tick', async t => {
  /** The page without its result and the note that takes an earlier one back. */
  const outside = body => body.replace(/<h2 id="result">[\s\S]*?<\/(?:article|form)>/, '').replace(/<p class="gap"><strong>The earlier [^<]*<\/strong><\/p>/, '');
  const same = async (s, rows, look = body => body) => {
    const pages = [];
    for (const row of rows) {
      s.sql.prepare(`UPDATE trips SET ${Object.keys(row).map(k => k + '=?')}`).run(...Object.values(row));
      const before = (await s.get()).body, after = (await s.get(s.path, {Cookie: TICK})).body;
      assert.doesNotMatch(before, ANSWERS);
      assert.match(after, /<h2 id="result">[\s\S]*<\/article>/);
      pages.push([look(before), outside(look(after))]);
    }
    for (const page of pages.slice(1)) assert.deepEqual(page, pages[0]);
    return pages[0].map(text);
  };
  const boats = [23, 30, 31, 40, null].map(boat_length_ft => ({boat_length_ft}));
  const limits = [[30, 40, 10], [1, 1, .5], [7, 9, 2.5]].map(([wind_limit, gust_limit, sea_limit]) => ({wind_limit, gust_limit, sea_limit}));
  for (const [name, words, held] of [['a length', '30 FT', false], ['every boat', 'ALL', true], ['no length we can read', 'SMALL CRAFT', true]]) await t.test('a restriction that names ' + name, async t => {
    const s = await world(t, {}, {set: s => { s.bar = bars(FRIDAY - HOUR, 'Restrictions', words); }});
    const [before] = await same(s, boats.flatMap(boat => limits.map(limit => ({...boat, ...limit}))));
    assert.match(before, /Coast Guard, Fri 11 am: RESTRICTS/);
    assert.equal(/We can't call this trip/.test(before), held, 'said to everyone only when it holds every boat');
  });
  await t.test('the restriction does hold the boat it names, once ticked', async t => {
    const s = await world(t, {boat_length_ft: 40}, {set: s => { s.bar = bars(FRIDAY - HOUR, 'Restrictions', '30 FT'); }}), read = async () => text((await s.get(s.path, {Cookie: TICK})).body);
    assert.match(await read(), /Result against the trip limits WITHIN your limits all trip/);
    s.sql.exec('UPDATE trips SET boat_length_ft=30,last_assessment=NULL');
    assert.match(await read(), /Result against the trip limits We can't call this trip within your limits/);
    s.sql.exec('UPDATE trips SET wind_limit=1');
    assert.match(await read(), /Result against the trip limits ABOVE your limits from about 6 am We can't call this trip within your limits/);
  });
  await t.test('a restriction, and no report file for a day', async t => {
    const s = await world(t, {}, {start: FRIDAY - 24 * HOUR, set: s => { s.bar = bars(FRIDAY - 25 * HOUR, 'Restrictions', '30 FT'); }});
    s.bar = null;
    await s.tick(FRIDAY + HOUR);
    const [before] = await same(s, boats);
    assert.match(before, /Coast Guard, Thu 11 am: RESTRICTS boats 30 ft or less at Morro Bay\..*We can't call this trip/);
  });
  await t.test('an hour without sea height, with a sea limit and without', async t => {
    // K-07 lets a limit be blank; this base's columns still refuse null, so a value that is not a number stands for it.
    const s = await world(t, {}, {set: s => { s.sea = when => when < at('2027-04-03T15:00:00Z') ? null : 2; }});
    const [before] = await same(s, [{sea_limit: 6}, {sea_limit: ''}]);
    assert.match(before, /Not checked: 6 am – 7 am\./);
  });
  await t.test('the launch: only that a trip from Port San Luis has no entrance section', async t => {
    const s = await world(t, {}, {set: s => { s.bar = bars(FRIDAY - HOUR, 'Restrictions', '30 FT'); }}), ramp = launch_point => ({launch_point});
    const [morro] = await same(s, [ramp(null), ramp('morro-bay-public-launch')]), [luis] = await same(s, [ramp('port-san-luis-launch'), ramp('olde-port-beach')]);
    assert.doesNotMatch(luis, /Morro Bay entrance|Coast Guard, /);
    assert.equal(luis, morro.replace(/Morro Bay entrance Coast Guard, .*? at Morro Bay\. (?:Our own entrance estimate [^.]*\. )?/, ''));
  });
  await t.test('after the trip: a message in the night, which only the lower limits had, does not show', async t => {
    const pages = [];
    for (const wind_limit of [30, 12]) await t.test(`wind limit ${wind_limit}`, async t => {
      const s = await world(t, {wind_limit, gust_limit: 35});
      await s.run(FRIDAY_6PM);
      const sent = s.said('pat').length;
      s.wind = () => 15;
      await s.run(FRIDAY_6PM + 4 * HOUR);
      assert.equal(s.said('pat').length - sent, wind_limit === 12 ? 1 : 0);
      s.set(at('2027-04-04T02:00:00Z'));
      pages.push((await s.get()).body.replaceAll(s.id, 'ID'));
      assert.match(text((await s.get(s.path, {Cookie: TICK})).body), wind_limit === 12 ? /What we last sent, Fri, Apr 2, 6:15 pm Pacific ABOVE/ : /What we last sent, Fri, Apr 2, 6 pm Pacific WITHIN/);
    });
    assert.equal(pages[1], pages[0]);
  });
});

test('the Coast Guard line, the last check and the buoy always name their day', async t => {
  await t.test('a report of the day before the trip, then the next morning', async t => {
    const s = await world(t, {}, {set: s => { s.bar = bars(FRIDAY - HOUR, 'Restrictions', '30 FT'); }});
    assert.match(text((await s.get()).body), /Last checked Fri, Apr 2, noon Pacific\..*Coast Guard, Fri 11 am: RESTRICTS boats 30 ft or less at Morro Bay\..*read Fri, Apr 2, 11:30 am Pacific\./);
    assert.match(text((await s.get(s.path + '?lang=es')).body), /Última revisión: vie 2 de abr, mediodía.*Guardia Costera, vie 11 a\. m\.: RESTRINGE las embarcaciones de 30 pies o menos en Morro Bay\..*leída vie 2 de abr, 11:30 a\. m\./);
    await s.run(at('2027-04-03T12:00:00Z'));
    assert.match(text((await s.get()).body), /Coast Guard, Fri 11 am: RESTRICTS/);
  });
  await t.test('from six days back the date, because the weekday could be either of two', async t => {
    const s = await world(t, {}, {set: s => { s.bar = bars(FRIDAY - 7 * 24 * HOUR, 'Restrictions', '30 FT'); }});
    assert.match(text((await s.get()).body), /Coast Guard, Mar 26, noon: RESTRICTS/);
  });
});

test('a trip that ended while the owner looked at the question is over, not stopped', async t => {
  const END = at('2027-04-03T20:00:00Z'), same = {'Sec-Fetch-Site': 'same-origin', Origin: 'null'};
  const s = await world(t), owner = await signIn(s, 'pat'), before = {...s.sql.prepare('SELECT * FROM trips').get()};
  s.set(END - 60000);
  assert.match((await s.get(`${s.path}/cancel`, {Cookie: owner})).body, /Yes, stop watching/);
  s.set(END + 60000);
  assert.equal((await s.post(`${s.path}/cancel`, {...same, Cookie: owner})).status, 303);
  assert.deepEqual({...s.sql.prepare('SELECT * FROM trips').get()}, before);
  assert.deepEqual(events(s), []);
  const page = text((await s.get(s.path, {Cookie: owner})).body);
  assert.match(page, /This trip is over\. We have stopped checking it\./);
  assert.doesNotMatch(page, /We've stopped watching/);
  // To its last minute it can be stopped.
  s.set(END);
  await s.post(`${s.path}/cancel`, {...same, Cookie: owner});
  assert.deepEqual([trip(s).enabled, events(s).length], [0, 1]);
});
