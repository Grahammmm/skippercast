// K-19, the Thursday weekend letter. The first four tests are the four checks of the spec, by name; the rest are the corners of them.
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import test from 'node:test';
import {bars, D1_QUERIES} from './helpers/trip-clock.mjs';
import {ADDRESS, FRI, gale, HOUR, MINUTE, notice, pacific, plugs, SAT, SETTING, STREAM, THU, world, ZONE} from './helpers/weekend-world.mjs';

const FIVE = pacific(THU, 17);

test('the weekend claim allows a lifted bounce but still blocks an active stop', async t => {
  const {addressHash} = await import('../server/email.ts');
  const s = await world(t);
  await people(s, 'pat', 'bea');
  const add = s.sql.prepare("INSERT INTO email_stop(address_hash,scope,reason,at) VALUES(?,'all',?,?)");
  add.run(await addressHash(s.env, 'pat@example.com'), 'lifted', s.now);
  add.run(await addressHash(s.env, 'bea@example.com'), 'HardBounce', s.now);
  await s.tick(FIVE);
  assert.deepEqual(s.sent.map(m => m.To), ['pat@example.com']);
});
/** Words that would judge a weekend nobody asked us to judge. Names of official notices are the only words that aren't ours. */
const JUDGES = /\b(within|close|closer|good|great|safe|safely|safest|fine|calm|calmer|nice|ideal|perfect|okay|ok|favou?rable|easy|gentle|enjoy|dentro|cerca|buen|buena|bueno|segur[oa]s?|tranquil[oa]s?|calma|perfect[oa]|favorable|disfruta)\b/i;
const linesOf = mail => mail.TextBody.split('\n').filter(Boolean);
const people = async (s, ...who) => { for (const one of who) { await s.signIn(one); assert.equal((await s.tick_(one, true)).status, 200); } };

test('check 1: only a confirmed address with a box of its own that was unticked gets it, and an unsubscribe counts before the next send, also in the middle of a run', async t => {
  const s = await world(t);
  await s.signIn('pat'); await s.signIn('bea'); await s.signIn('cal'); await s.signIn('dan');
  assert.deepEqual((await s.send('/api/email-link')).data.weekend, {on: false, port: null, version: 'weekend-1', ports: [{id: 'morro-bay', name: 'Morro Bay'}, {id: 'port-san-luis', name: 'Port San Luis · Avila Beach'}]}, 'the box is there, and unticked');
  assert.deepEqual(s.rows('weekend_email'), [], 'looking stores nothing');
  for (const who of ['pat', 'bea', 'cal']) assert.equal((await s.tick_(who, true)).status, 200);
  // Bea unsubscribes while Postmark has the first letter, of whoever is first; the others are still to come.
  let other = null; s.onFetch = async url => { if (!url.endsWith('/email') || other) return; other = true; for (const who of ['pat', 'bea', 'cal']) await s.tick_(who, false); };
  await s.tick(FIVE);
  assert.equal(s.sent.length, 1, 'only the one that Postmark had already');
  s.onFetch = null; for (const who of ['pat', 'bea', 'cal']) assert.equal((await s.tick_(who, true)).status, 200);
  await s.tick(FIVE + 15 * MINUTE); assert.ok(!s.to().includes('dan@example.com'), 'Dan never ticked');
  // The next week: one by the link's button, one by the mail program's own button.
  const week = 7 * 24 * HOUR, before = s.sent.length; await s.tick(FIVE + week); const letters = s.sent.slice(before);
  assert.deepEqual(letters.map(m => m.To).sort(), ['bea@example.com', 'cal@example.com', 'pat@example.com']);
  const [byPage, byProgram] = [letters.find(m => m.To[0] === 'p'), letters.find(m => m.To[0] === 'b')];
  const opened = await s.send(s.link(byPage), {who: null}); assert.equal(opened.status, 200); assert.match(opened.text, /<form method="post">/);
  assert.deepEqual(s.rows('email_stop'), [], 'opening the link does nothing');
  assert.equal((await s.send(s.link(byPage), {method: 'POST', who: null, form: ''})).status, 200);
  const header = Object.fromEntries(byProgram.Headers.map(h => [h.Name, h.Value])); assert.equal(header['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  assert.equal((await s.send(new URL(header['List-Unsubscribe'].slice(1, -1)).pathname, {method: 'POST', who: null, headers: null, form: 'List-Unsubscribe=One-Click'})).status, 200);
  const then = s.sent.length; await s.tick(FIVE + 2 * week); assert.deepEqual(s.to().slice(then), ['cal@example.com']);
  // Sign-in links still come to an address that was taken off.
  assert.equal((await s.send('/api/email-link', {method: 'POST', who: null, body: {email: 'pat@example.com'}})).status, 202); assert.equal(s.sent.at(-1).To, 'pat@example.com'); assert.equal(s.sent.at(-1).MessageStream, 'outbound');
  assert.deepEqual((await s.send('/api/email-link')).data.weekend, {unsubscribed: true}); assert.equal((await s.tick_('pat', true)).status, 409, 'the link is for good');
});

test('check 2: a gale warning leads the subject and the first line, nothing after it says the trip is fine, and it waits for Graham\'s yes', async t => {
  const s = await world(t); await people(s, 'pat'); await s.signIn('eva'); await s.tick_('eva', true, 'morro-bay', 'es'); s.alerts = {[ZONE]: [gale()]};
  await s.run(pacific(THU, 18)); assert.deepEqual(s.sent, []); assert.equal(s.told.filter(w => /Gale Warning/.test(w)).length, 1, 'he is told once'); assert.match(s.told.at(-1), /Morro Bay/);
  assert.equal((await s.send('/admin/weekend')).status, 404, 'nobody else has that page'); assert.equal((await s.yes(2, 'pat')).status, 404);
  const [number] = await s.waiting(), shown = (await s.page()).text; assert.equal((await s.yes(number)).status, 303); await s.tick(pacific(THU, 18, 15));
  assert.deepEqual(s.to().sort(), ['eva@example.com', 'pat@example.com']);
  for (const mail of s.sent) {
    assert.match(mail.Subject, /^Gale Warning/); const [first] = linesOf(mail); assert.match(first, /Gale Warning/); assert.match(mail.HtmlBody.replace(/<[^>]+>/g, ' ').trim(), /^[^.]*Gale Warning/);
    assert.doesNotMatch(mail.Subject + mail.TextBody + mail.HtmlBody.replace(/<[^>]+>/g, ' '), JUDGES);
    // What he read is what went out, to the letter.
    const own = mail.TextBody.split('\n\nUnsubscribe: ')[0]; assert.ok(shown.replaceAll('&#39;', "'").replaceAll('&quot;', '"').replaceAll('&amp;', '&').includes(own));
  }
});
test('check 2: without his yes nothing goes out that week', async t => {
  const s = await world(t); await people(s, 'pat'); s.alerts = {[ZONE]: [gale()]};
  await s.run(pacific(FRI, 11, 45)); const [number] = await s.waiting(); assert.ok(number); s.set(pacific(FRI, 12)); assert.equal((await s.yes(number)).status, 409, 'at noon it is too late');
  await s.run(pacific(SAT, 12)); assert.deepEqual(s.sent, []);
});

test('check 3: numbers with their time and source, the offer only where something is on sale, the unsubscribe link and the postal address, and no word that judges', async t => {
  const s = await world(t); await people(s, 'pat'); await s.signIn('eva'); await s.tick_('eva', true, 'port-san-luis', 'es');
  s.wind = at => at >= pacific(SAT, 14) && at < pacific(SAT, 15) ? 21 : 7; await s.tick(FIVE); assert.equal(s.sent.length, 2);
  const [en, es] = ['pat', 'eva'].map(who => s.sent.find(m => m.To.startsWith(who)));
  for (const mail of [en, es]) {
    assert.equal(mail.MessageStream, STREAM); assert.ok(mail.TextBody.includes(ADDRESS) && mail.HtmlBody.includes(ADDRESS)); assert.ok(s.link(mail)); assert.ok(mail.HtmlBody.includes(s.link(mail)));
    for (const text of [mail.TextBody, mail.HtmlBody]) assert.match(text, /ECMWF data: Copyright © 2027 European Centre[^]*Creative Commons Attribution 4\.0/);
    assert.doesNotMatch(mail.Subject + mail.TextBody + mail.HtmlBody.replace(/<[^>]+>/g, ' '), JUDGES);
    assert.doesNotMatch(mail.TextBody, /On sale|A la venta|\$|\.\.(\s|$)/);
  }
  assert.equal(en.Subject, 'Weekend outlook for Morro Bay, Apr 2 to Apr 4'); assert.match(linesOf(en)[0], /^At Thu, Apr 1, 5 pm NWS had no warning or advisory posted/);
  assert.match(en.TextBody, /Fri, Apr 2, 5 pm to midnight: wind 7 kt, gusts 9 kt, seas 2\.0 ft at 9 s/); assert.match(en.TextBody, /Sat, Apr 3, noon to midnight: wind 7 to 21 kt, gusts 9 to 23 kt/); assert.match(en.TextBody, /Sun, Apr 4, noon to midnight/); assert.doesNotMatch(en.TextBody, /Apr 5/);
  assert.match(en.TextBody, /NOAA and the European Centre[^\n]*forecast of Thu, Apr 1, 5 pm/); assert.match(en.TextBody, /Morro Bay entrance: Coast Guard, [^\n]* no restrictions/); assert.doesNotMatch(es.TextBody, /Guardia Costera/, 'Port San Luis has no entrance line');
  // The order: what is posted, the numbers, the sentence about limits and later warnings, the link and the address.
  const order = ['NWS had', 'Forecast numbers', 'Fri, Apr 2', 'ECMWF data', "We don't know your boat", 'Unsubscribe: ', ADDRESS].map(w => en.TextBody.indexOf(w)); assert.deepEqual(order, [...order].sort((a, b) => a - b)); assert.ok(order[0] >= 0);
});
test('check 3: without a postal address in the setting nothing is sent', async t => { const s = await world(t, undefined, {yes: false}); s.people(1); s.env.WEEKEND_EMAIL = JSON.stringify({...SETTING, address: ''}); await s.run(pacific(FRI, 12)); assert.equal(s.postmark.tries(), 0); });
test('check 3: something is on sale: one line, for whoever doesn\'t pay and isn\'t exempt', async t => {
  const s = await world(t); await people(s, 'pat', 'old', 'paid'); s.sql.prepare("UPDATE users SET created_at='2026-12-01T00:00:00.000Z' WHERE id=(SELECT user_id FROM account_email WHERE email='old@example.com')").run();
  const paid = s.sql.prepare("SELECT user_id FROM account_email WHERE email='paid@example.com'").get().user_id;
  Object.assign(plugs, {consent: {path: '/made-up', seats: async () => true}, memberOf: async (_env, owner) => owner === paid ? {channels: ['push'], anyHour: false, plan: 'paying', since: 0} : null});
  Object.assign(s.env, {TRIP_LIMITS_FROM: '2027-03-01T00:00:00-08:00', TRIP_OFFER: JSON.stringify([{plan: 'annual', price: 1, ends: 'P12M', from: '2027-03-01', until: null}])});
  await s.tick(FIVE); const has = who => /On sale now/.test(s.sent.find(m => m.To.startsWith(who)).TextBody);
  assert.deepEqual([has('pat'), has('old'), has('paid')], [true, false, false]); const text = s.sent.find(m => m.To.startsWith('pat')).TextBody; assert.equal(text.match(/On sale now/g).length, 1); assert.ok(text.indexOf('Sun, Apr 4') < text.indexOf('On sale now') && text.indexOf('On sale now') < text.indexOf('Unsubscribe: ')); assert.doesNotMatch(text, /\$/);
});

test('check 4: one letter for each person and week, no old numbers, and off is off', async t => {
  await t.test('two runs at once, and again', async t => {
    const s = await world(t); s.people(12); await s.tick(FIVE); assert.equal(new Set(s.to()).size, 12); assert.equal(s.sent.length, 12);
    s.runs.length = 0; await s.tick(FIVE + 15 * MINUTE); assert.equal(s.runs.length, 2, 'whoever had his is not looked at again: the cron, and one run that finds nobody');
    s.queued.push({weekend: {}}, {weekend: {}}); await s.deliver(); await s.run(pacific(FRI, 12)); assert.equal(s.sent.length, 12);
  });
  await t.test('a second run in the middle of the first', async t => {
    const s = await world(t); s.people(5); let once = true; const {consumeTripChecks} = await import('../server/trip-queue.ts');
    const batch = () => ({queue: 'x', messages: [{body: {weekend: {port: 'morro-bay'}}, attempts: 1, ack() {}, retry() {}}]});
    await s.tick(FIVE - 5 * MINUTE); s.set(FIVE); s.onFetch = async () => { if (once) { once = false; await consumeTripChecks(batch(), s.env, s.now); } };
    await consumeTripChecks(batch(), s.env, s.now); s.onFetch = null; await s.tick(FIVE + 15 * MINUTE); assert.deepEqual([...s.to()].sort(), [...new Set(s.to())].sort()); assert.equal(s.sent.length, 5);
  });
  await t.test('the Worker stops right after Postmark took one: the others get theirs, and nobody two', async t => {
    const s = await world(t); s.people(4); const {DB} = s.env; let broken = false;
    s.env.DB = {...DB, prepare: q => { if (broken || /^UPDATE email SET state = 'sent'/.test(q)) { broken = true; throw Error('the Worker has stopped'); } return DB.prepare(q); }, batch: list => { if (broken) throw Error('the Worker has stopped'); return DB.batch(list); }};
    await s.tick(FIVE).catch(() => {}); assert.ok(broken); assert.equal(s.sent.length, 1); s.env.DB = DB;
    await s.tick(FIVE + 15 * MINUTE); await s.tick(FIVE + 30 * MINUTE); assert.equal(s.sent.length, 4); assert.equal(new Set(s.to()).size, 4);
  });
  await t.test('another port, another address, unticked and ticked again: still one letter that week', async t => {
    const s = await world(t); await people(s, 'pat'); await s.tick(FIVE); assert.equal(s.sent.length, 1);
    await s.tick_('pat', true, 'port-san-luis'); await s.tick(FIVE + 15 * MINUTE); await s.tick_('pat', false); await s.tick_('pat', true); s.sql.exec("UPDATE account_email SET email='new@example.com' WHERE email='pat@example.com'");
    await s.run(pacific(FRI, 12)); assert.equal(s.sent.length, 1); await s.tick(FIVE + 7 * 24 * HOUR); assert.deepEqual(s.to(), ['pat@example.com', 'new@example.com']);
  });
  await t.test('the forecast is old or missing at 5: tried again until 9, then not that week', async t => {
    for (const [what, set] of [['more than three hours old', s => { s.built = pacific(THU, 13, 59); }], ['no model run of the last 36 hours', s => { s.runAge = 37; }], ['not there', s => { s.readable = false; }], ['too short for Sunday', s => { s.reach = 40; }]]) await t.test(what, async t => {
      const s = await world(t); s.people(2); s.set(pacific(THU, 16)); set(s); await s.run(pacific(THU, 20, 45)); assert.deepEqual(s.sent, []);
      s.set(pacific(THU, 21)); Object.assign(s, {built: undefined, runAge: 6, readable: true, reach: 120}); await s.run(pacific(SAT, 0)); assert.deepEqual(s.sent, [], 'after nine it is over');
      const other = 7 * 24 * HOUR; await s.tick(FIVE + other); assert.equal(s.sent.length, 2, 'the next week it goes');
    });
    const s = await world(t); s.people(2); s.built = pacific(THU, 13); await s.run(pacific(THU, 19)); assert.deepEqual(s.sent, []); s.built = undefined; await s.tick(pacific(THU, 19, 15)); assert.equal(s.sent.length, 2); assert.match(s.sent[0].TextBody, /forecast of Thu, Apr 1, 7 pm/);
  });
  await t.test('the warnings could not be read: no letter says there are none', async t => { const s = await world(t); s.people(1); s.deaf.add(ZONE); await s.run(pacific(THU, 19)); assert.deepEqual(s.sent, []); s.deaf.clear(); await s.tick(pacific(THU, 19, 15)); assert.equal(s.sent.length, 1); });
});

test('off, in each of its parts: no box, no row, no letter, and not one query more', async t => {
  const story = async (t, change, on = true) => {
    const s = await world(t, pacific(THU, 16, 45), {on, setting: null, yes: false}); change(s.env); s.trip('pat-1', SAT, 6, 13);
    if (on) await s.signIn('pat');
    const {DB} = s.env; let n = 0; const count = one => { for (const name of ['first', 'all', 'run']) { const own = one[name]; one[name] = function (...a) { n++; return own.apply(this, a); }; } return one; };
    s.env.DB = {...DB, prepare: q => count(DB.prepare(q)), batch: list => { n++; return DB.batch(list); }};
    assert.equal((await s.send('/api/email-link')).data.weekend, undefined); assert.equal((await s.tick_('pat', true)).status, on ? 404 : 401);
    await s.send('/api/privacy'); assert.equal((await s.send('/admin/weekend', {who: 'graham'})).status, 404); assert.equal((await s.send('/email/unsubscribe/en/' + 'a'.repeat(64) + '.' + 'b'.repeat(64), {who: null})).status, 404);
    await s.run(pacific(THU, 18)); for (const table of ['weekend_email', 'weekend_text', 'weekend_sent']) assert.deepEqual(s.rows(table), []); assert.equal(s.sent.length, 0); assert.deepEqual(s.told, []);
    return n;
  };
  // Counted with this same story on the commit this was built on (415bdb99e13), with email on and with email off.
  const TODAY = {on: 147, off: 66};
  const good = JSON.stringify(SETTING);
  await t.test('no setting', async t => { const n = await story(t, () => {}); t.diagnostic('queries ' + n); assert.equal(n, TODAY.on); });
  await t.test('email off', async t => { const n = await story(t, env => { env.WEEKEND_EMAIL = good; }, false); t.diagnostic('queries ' + n); assert.equal(n, TODAY.off); });
  const {on: _on, ...noSwitch} = SETTING, {address: _address, ...noAddress} = SETTING;
  const wrong = {empty: '', 'not JSON': '{on', 'a list': '[]', 'null': 'null', 'the switch is off': {...SETTING, on: false}, 'the switch is a word': {...SETTING, on: 'true'}, 'no switch': noSwitch, 'no address': noAddress, 'an address with nothing in it': {...SETTING, address: '   '},
    'half an address': {...SETTING, address: 'Morro Bay'}, 'an address on two lines': {...SETTING, address: ADDRESS.replace(', ', '\n')}, 'an address that isn\'t text': {...SETTING, address: 93442}, 'no first day': {...SETTING, from: null}, 'a day that isn\'t one': {...SETTING, until: '2027-11-31'}, 'ends before it begins': {...SETTING, until: '2027-02-01'},
    'no stream': {...SETTING, stream: ''}, 'the stream of the trip messages': {...SETTING, stream: 'outbound'}, 'one key too many': {...SETTING, note: 'x'}};
  for (const [what, value] of Object.entries(wrong)) await t.test(what, async t => { assert.equal(await story(t, env => { env.WEEKEND_EMAIL = typeof value === 'string' ? value : JSON.stringify(value); }), TODAY.on + (what === 'the switch is off' ? 6 * 4 : 0), 'switched off, each of the six quarter hours: one for the removal log, three to read the bounces of the letter\'s stream'); });
  for (const name of ['REMOVALS', 'EMAIL_LINK_KEY']) await t.test('without ' + name, async t => {
    const s = await world(t, pacific(THU, 16, 45), {yes: false}); s.people(1); delete s.env[name]; await s.run(pacific(THU, 18)); assert.equal(s.postmark.tries(), 0); assert.deepEqual(s.rows('weekend_text'), []);
  });
  await t.test('no setting of it is in the deploy files', () => {
    const root = new URL('../', import.meta.url), files = ['wrangler.jsonc', 'scripts/wrangler_config.mjs', ...readdirSync(new URL('.github/workflows', root)).map(f => '.github/workflows/' + f)];
    for (const file of files) assert.doesNotMatch(readFileSync(new URL(file, root), 'utf8'), /WEEKEND_EMAIL|"REMOVALS"/, file);
  });
});

test('when it goes: Thursday at 5 pm Pacific in season, also in the weeks the clocks change', async t => {
  for (const [what, thursday, utc] of [['before spring forward', '2027-03-11', '2027-03-12T01:00:00.000Z'], ['after it', '2027-03-18', '2027-03-19T00:00:00.000Z'], ['before fall back', '2027-11-04', '2027-11-05T00:00:00.000Z'], ['after it', '2027-11-11', '2027-11-12T01:00:00.000Z']]) await t.test(what + ', ' + thursday, async t => {
    const s = await world(t, pacific(thursday, 15)); s.people(1); let at = null; s.onFetch = url => { if (url.endsWith('/email')) at ??= s.now; };
    await s.run(pacific(thursday, 18)); assert.equal(new Date(at).toISOString(), utc); assert.equal(s.sent.length, 1);
    // The Sunday of the change has 23 or 25 hours, and none is called missing.
    assert.doesNotMatch(s.sent[0].TextBody, /No complete forecast/); assert.equal(s.sent[0].TextBody.match(/: wind /g).length, 5);
  });
  for (const [what, start, until] of [['the Thursday before the season', pacific('2027-02-25', 15), pacific('2027-02-26', 13)], ['the Thursday after it', pacific('2027-12-02', 15), pacific('2027-12-03', 13)], ['every other day of the week', pacific(FRI, 0), pacific('2027-04-07', 23, 45)]]) await t.test('not on ' + what, async t => {
    const s = await world(t, start); s.people(1); for (let at = start; at <= until; at += HOUR) await s.tick(at); assert.deepEqual(s.sent, []);
  });
});

test('a gale is posted while the letters are about to go, or after his yes', async t => {
  await t.test('at 4:50 pm: nothing goes at 5', async t => { const s = await world(t); s.people(3); await s.run(pacific(THU, 16, 45)); s.set(pacific(THU, 16, 50)); s.alerts = {[ZONE]: [gale()]}; await s.tick(FIVE); assert.deepEqual(s.sent, []); assert.ok(s.told.some(w => /Gale Warning/.test(w))); });
  await t.test('at 5:05 pm: whoever still waits gets no letter without it', async t => {
    const s = await world(t); s.people(3); s.readable = false; await s.tick(FIVE); s.set(pacific(THU, 17, 5)); s.alerts = {[ZONE]: [gale()]}; s.readable = true;
    await s.tick(pacific(THU, 17, 15)); assert.deepEqual(s.sent, []); const [n] = await s.waiting(); await s.yes(n); await s.tick(pacific(THU, 17, 30)); assert.equal(s.sent.length, 3); assert.ok(s.sent.every(m => /^Gale Warning/.test(m.Subject)));
  });
  await t.test('a run that hasn\'t seen it stops at the next letter once another run has', async t => {
    const s = await world(t); s.people(4); let once = true; const {consumeTripChecks} = await import('../server/trip-queue.ts'); await s.tick(FIVE - 5 * MINUTE); s.set(FIVE);
    const batch = () => ({queue: 'x', messages: [{body: {weekend: {port: 'morro-bay'}}, attempts: 1, ack() {}, retry() {}}]});
    s.onFetch = async () => { if (!once) return; once = false; s.alerts = {[ZONE]: [gale()]}; s.set(s.now + 6 * MINUTE); await consumeTripChecks(batch(), s.env, s.now); };
    await consumeTripChecks(batch(), s.env, FIVE); assert.equal(s.sent.length, 1);
  });
  for (const [what, change] of [['a second one comes', [gale(), notice('Small Craft Advisory', ZONE, pacific(SAT, 9), pacific(SAT, 21))]], ['it lasts longer', [gale(undefined, pacific('2027-04-04', 9))]], ['it is lifted', []]]) await t.test('after his yes ' + what + ': a new text waits', async t => {
    const s = await world(t); s.people(2); s.alerts = {[ZONE]: [gale()]}; await s.tick(FIVE); const [n] = await s.waiting(); assert.equal((await s.yes(n)).status, 303);
    s.set(s.now + 10 * MINUTE); s.alerts = {[ZONE]: change}; await s.run(pacific(THU, 18)); assert.deepEqual(s.sent, []); assert.equal((await s.yes(n)).status, 409, 'the old text is no longer to be had');
    const [m] = await s.waiting(); assert.ok(m > n); assert.equal((await s.yes(m)).status, 303); await s.tick(pacific(THU, 18, 15)); assert.equal(s.sent.length, 2);
  });
  await t.test('NWS issues the same one again with another start in the past: no new text', async t => {
    const s = await world(t); s.people(1); s.alerts = {[ZONE]: [gale(pacific(THU, 9))]}; await s.tick(FIVE); const [n] = await s.waiting(); await s.yes(n);
    s.alerts = {[ZONE]: [gale(pacific(THU, 17))]}; await s.tick(FIVE + 15 * MINUTE); assert.equal(s.sent.length, 1);
  });
  await t.test('his yes comes the next morning: the text is made anew when he looks, so its numbers are fresh', async t => {
    const s = await world(t); s.people(1); s.alerts = {[ZONE]: [gale()]}; await s.run(pacific(FRI, 8)); const [old] = s.rows('weekend_text').slice(-1); s.set(pacific(FRI, 8, 5));
    assert.equal((await s.yes(old.number)).status, 409, 'numbers of last night'); const [n] = await s.waiting(); assert.ok(n > old.number); assert.equal((await s.yes(n)).status, 303); await s.tick(pacific(FRI, 8, 15));
    assert.equal(s.sent.length, 1); assert.match(s.sent[0].TextBody, /forecast of Fri, Apr 2, 8 am/); assert.equal(s.told.filter(w => /Gale/.test(w)).length, 1, 'that alone is not told again');
  });
  await t.test('a yes whose numbers have grown old before it went out sends nothing', async t => {
    const s = await world(t); s.people(1); s.alerts = {[ZONE]: [gale()]}; await s.tick(FIVE); const [n] = await s.waiting(); await s.yes(n); s.set(pacific(THU, 20, 15)); await s.tick(); assert.deepEqual(s.sent, []); assert.ok((await s.waiting())[0] > n); assert.equal(s.told.filter(w => /Gale/.test(w)).length, 2, 'and he is told');
  });
});

test('nothing is said to be posted or not from an old reading: NWS answered a quarter hour ago and doesn\'t now', async t => {
  const s = await world(t); s.people(2); s.readable = false; await s.tick(FIVE); s.readable = true; s.deaf.add(ZONE); s.alerts = {[ZONE]: [gale()]}; s.set(pacific(THU, 17, 15)); await s.run(pacific(THU, 17, 45)); assert.deepEqual(s.sent, []); assert.equal(s.told.length, 0);
  s.deaf.clear(); await s.tick(pacific(THU, 18)); assert.deepEqual(s.sent, []); assert.ok(s.told.some(w => /Gale Warning/.test(w)));
});
test('the reading that is kept from a run four minutes ago is none either', async t => {
  const s = await world(t); s.people(2); s.readable = false; await s.tick(FIVE); s.readable = true; s.deaf.add(ZONE); s.set(FIVE + 4 * MINUTE); s.queued.push({weekend: {port: 'morro-bay'}}); await s.deliver(); assert.deepEqual(s.sent, []);
  s.deaf.clear(); s.queued.push({weekend: {port: 'morro-bay'}}); await s.deliver(); assert.equal(s.sent.length, 2);
});
test('nor is the reading of a run half a minute ago, for the water or for the coast', async t => {
  for (const what of ['the water', 'the coast']) await t.test(what, async t => {
    const s = await world(t); s.people(2); s.readable = false; await s.tick(FIVE); s.readable = true; const zones = [...new Set(s.nwsReads)]; assert.ok(zones.length > 1);
    for (const zone of zones) if ((zone === ZONE) === (what === 'the water')) s.deaf.add(zone); s.set(FIVE + MINUTE / 2); s.queued.push({weekend: {port: 'morro-bay'}}); await s.deliver(); assert.deepEqual(s.sent, []);
    s.deaf.clear(); s.queued.push({weekend: {port: 'morro-bay'}}); await s.deliver(); assert.equal(s.sent.length, 2);
  });
});
test('an answer of NWS that goes on on another page, or is older than five minutes, is no reading', async t => {
  const more = {next: 'https://api.weather.gov/alerts/active?zone=made-up&cursor=2'};
  for (const [what, nws] of [['the water, first of two pages', (zones, a) => { if (zones.includes(ZONE)) a.body.pagination = more; }], ['the coast, first of two pages', (zones, a) => { if (!zones.includes(ZONE)) a.body.pagination = more; }],
    ['the coast, nine minutes old', (zones, a) => { if (!zones.includes(ZONE)) { a.at = Date.now() - 9 * MINUTE; a.body.updated = new Date(a.at).toISOString(); } }]]) await t.test(what, async t => {
    const s = await world(t); s.people(2); s.nws = nws; await s.tick(FIVE); assert.deepEqual(s.sent, []); s.nws = null; await s.tick(FIVE + 15 * MINUTE); assert.equal(s.sent.length, 2);
  });
  await t.test('for a trip check it is a request that failed: what it has applies, and the last full reading counts for its hour', async t => {
    const s = await world(t), {tripZones} = await import('../server/trip-zones.ts'), {weekendPorts} = await import('../server/weekend-letter.ts');
    const {region, point} = weekendPorts().find(p => p.id === 'morro-bay'), read = () => tripZones(s.env, region, point, null, s.now, new Map()); s.alerts = {[ZONE]: [gale()]}; s.nws = (_zones, a) => { a.body.pagination = more; };
    const seen = async () => { const {alerts, unread, now} = await read(); return [alerts.map(a => a.event), unread, !!now]; }; assert.deepEqual(await seen(), [['Gale Warning'], true, false], 'never read in full');
    const half = s.nws; s.nws = null; s.alerts = {}; assert.deepEqual(await seen(), [[], false, true]); s.nws = half; s.alerts = {[ZONE]: [gale()]};
    s.set(s.now + 30 * MINUTE); assert.deepEqual(await seen(), [['Gale Warning'], false, false], 'half an hour later'); s.set(s.now + 30 * MINUTE); assert.deepEqual(await seen(), [['Gale Warning'], true, false], 'an hour later');
  });
});
test('the Worker stops in the middle of an unsubscribe by the link: his tick is out, also for his next address', async t => {
  const s = await world(t); await people(s, 'pat'); await s.tick(FIVE); const {DB} = s.env, link = s.link(s.sent[0]);
  s.env.DB = {...DB, prepare: q => { if (/INTO email_stop/.test(q)) throw Error('the Worker has stopped'); return DB.prepare(q); }}; assert.equal((await s.send(link, {method: 'POST', who: null, form: ''})).status, 503); s.env.DB = DB;
  assert.deepEqual(s.rows('email_stop'), []); assert.ok(s.rows('weekend_email')[0].ended_at); assert.ok(s.notes.some(n => n.split('/')[2] === 'person'));
  s.sql.exec("UPDATE account_email SET email='new@example.com' WHERE email='pat@example.com'"); await s.tick(FIVE + 7 * 24 * HOUR); assert.equal(s.sent.length, 1);
});
test('switched off, a link still works, and what the removal log didn\'t take gets there', async t => {
  const s = await world(t); await people(s, 'pat'); await s.tick(FIVE); const link = s.link(s.sent[0]); s.env.WEEKEND_EMAIL = JSON.stringify({...SETTING, on: false}); s.bucketDown = true;
  assert.equal((await s.send(link, {method: 'POST', who: null, form: ''})).status, 200); assert.ok(s.rows('weekend_email')[0].unnoted); s.bucketDown = false; await s.tick(FIVE + 15 * MINUTE); assert.equal(s.rows('weekend_email')[0].unnoted, null); assert.ok(s.notes.some(n => n.split('/')[2] === 'person'));
});
test('he unticks while the log is down, and closes his account before it is back: the untick is noted all the same, and nothing of him stays', async t => {
  const s = await world(t); await people(s, 'pat'); const account = s.rows('weekend_email')[0].account; s.bucketDown = true; const at = s.now; assert.equal((await s.tick_('pat', false)).status, 200);
  const {forgetWeekend} = await import('../server/weekend.ts'); await s.env.DB.batch(forgetWeekend(s.env.DB, account, s.now + MINUTE)); assert.ok(!JSON.stringify(s.rows('weekend_email')).includes(account));
  await s.tick(FIVE); assert.equal(s.rows('job_state').filter(r => r.key.includes(account)).length, 1); s.bucketDown = false; await s.tick(FIVE + 15 * MINUTE);
  const notes = s.notes.map(n => n.split('/')).filter(n => n[2] === 'person'); assert.deepEqual(notes.map(n => [n[3], Number(n[5])]), [['weekend-email:' + account, at]]); assert.equal(s.rows('job_state').filter(r => r.key.includes(account)).length, 0);
  await s.tick(FIVE + 30 * MINUTE); assert.equal(s.notes.filter(n => n.split('/')[2] === 'person').length, 1);
});
test('switched off, what came of the letters that went out is still asked in their own stream', async t => {
  const s = await world(t); await people(s, 'pat'); await s.tick(FIVE); assert.equal(s.sent.length, 1); s.sql.exec("UPDATE email SET state='sending',message_id=NULL,due_at=0 WHERE kind='weekend'"); s.env.WEEKEND_EMAIL = JSON.stringify({...SETTING, on: false});
  const urls = []; s.onFetch = async url => { urls.push(url); }; await s.tick(FIVE + 15 * MINUTE); const asked = urls.filter(u => u.includes('/messages/outbound')); assert.ok(asked.length); assert.ok(asked.every(u => u.includes('messagestream=' + STREAM)), asked.join(' '));
});
test('nobody to tell: Postmark is asked about no other stream than without the letter', async t => {
  for (const tell of [true, false]) await t.test(tell ? 'somebody to tell' : 'nobody', async t => {
    const s = await world(t, undefined, {yes: false}), urls = []; if (!tell) plugs.tellGraham = null; s.onFetch = async url => { urls.push(url); }; await s.run(pacific(THU, 13)); assert.ok(urls.length); assert.equal(urls.some(u => u.includes(STREAM)), tell);
  });
});
test('the entrance can\'t be read: no letter for Morro Bay, whatever was read before; Port San Luis has none to read', async t => {
  await t.test('never read', async t => { const s = await world(t); s.people(1); s.people(1, 'port-san-luis'); s.bar = null; s.sql.exec('DELETE FROM bar_reports'); await s.run(pacific(THU, 17, 30)); assert.deepEqual(s.to(), ['person-port-san-luis-0000@example.com']); s.bar = undefined; await s.tick(pacific(THU, 17, 45)); assert.equal(s.sent.length, 2); });
  await t.test('read a quarter hour ago, and not now', async t => {
    const s = await world(t); s.people(1); s.readable = false; await s.tick(FIVE); s.readable = true; s.bar = Error('down'); await s.tick(FIVE + 15 * MINUTE); assert.deepEqual(s.sent, []); s.bar = bars(pacific(THU, 17, 20), 'Restricted', '30 FT'); await s.tick(FIVE + 30 * MINUTE); assert.deepEqual(s.sent, []); assert.ok(s.told.some(w => /entrance restriction/.test(w)));
  });
  await t.test('he looks fourteen minutes after it was read: the text is there; when it can\'t be read, the page says so', async t => {
    const s = await world(t); s.people(1); s.alerts = {[ZONE]: [gale()]}; await s.tick(FIVE); s.set(FIVE + 14 * MINUTE); assert.equal((await s.waiting()).length, 1); s.set(s.now + 2 * MINUTE); s.deaf.add(ZONE); assert.equal((await s.waiting()).length, 0); assert.match((await s.page()).text, /Morro Bay can(&#39;|')t be shown right now/);
  });
});
test('a text he released doesn\'t go once one of its model runs is too old for the trip checks, though the feed is fresh', async t => {
  const s = await world(t); s.people(1); s.alerts = {[ZONE]: [gale()]}; s.built = FIVE; s.runAge = 35; await s.tick(FIVE); await s.yes((await s.waiting())[0]); s.set(FIVE + 75 * MINUTE); await s.tick(); assert.deepEqual(s.sent, []);
  Object.assign(s, {built: undefined, runAge: 6}); await s.tick(FIVE + 90 * MINUTE); assert.deepEqual(s.sent, []); await s.yes((await s.waiting())[0]); await s.tick(FIVE + 105 * MINUTE); assert.equal(s.sent.length, 1);
});
test('a slow look at who may buy ends the run before the letter, not after it', async t => {
  const s = await world(t); s.people(3); let slow = true; Object.assign(plugs, {consent: {path: '/made-up', seats: async () => true}, memberOf: async () => { if (slow) { slow = false; s.set(s.now + 3 * MINUTE); s.alerts = {[ZONE]: [gale()]}; } return null; }});
  Object.assign(s.env, {TRIP_LIMITS_FROM: '2027-03-01T00:00:00-08:00', TRIP_OFFER: JSON.stringify([{plan: 'annual', price: 1, ends: 'P12M', from: '2027-03-01', until: null}])});
  await s.tick(FIVE); assert.equal(slow, false); assert.deepEqual(s.sent, []); await s.tick(FIVE + 15 * MINUTE); assert.deepEqual(s.sent, []); assert.equal((await s.waiting()).length, 1);
});
test('what the clock forbids while a run is under way stops it before the next letter', async t => {
  const SECOND = MINUTE / 60, slow = (s, by) => { let once = true; s.onFetch = async url => { if (once && url.endsWith('/email')) { once = false; s.set(s.now + by); } }; };
  for (const [what, start, make] of [['the feed becomes too old', FIVE, s => { s.built = FIVE - 3 * HOUR + 30 * SECOND; }], ['a model run becomes too old', FIVE + HOUR - 30 * SECOND, s => { s.built = s.now; s.runAge = 35; }]]) await t.test(what, async t => {
    const s = await world(t); s.people(3); s.set(start); make(s); slow(s, 40 * SECOND); await s.tick(start); assert.equal(s.sent.length, 1);
    Object.assign(s, {built: undefined, runAge: 6}); await s.tick(start + 15 * MINUTE); assert.equal(s.sent.length, 3, 'the others get fresh numbers');
  });
  await t.test('before the first letter: a slow look at who may buy', async t => {
    const s = await world(t); s.people(2); s.built = FIVE - 3 * HOUR + 30 * SECOND; Object.assign(plugs, {consent: {path: '/made-up', seats: async () => true}, memberOf: async () => { s.set(s.now + 40 * SECOND); return null; }});
    Object.assign(s.env, {TRIP_LIMITS_FROM: '2027-03-01T00:00:00-08:00', TRIP_OFFER: JSON.stringify([{plan: 'annual', price: 1, ends: 'P12M', from: '2027-03-01', until: null}])}); await s.tick(FIVE); assert.deepEqual(s.sent, []);
  });
  await t.test('a text he released', async t => {
    const s = await world(t); s.people(3); s.alerts = {[ZONE]: [gale()]}; s.built = FIVE; await s.tick(FIVE); await s.yes((await s.waiting())[0]); slow(s, 40 * SECOND); await s.tick(FIVE + 3 * HOUR - 30 * SECOND); assert.equal(s.sent.length, 1);
  });
  await t.test('the minute ends between two letters, wherever the time goes: a gale posted meanwhile holds the rest', async t => {
    for (const at of ['the hash of the address', 'the last question']) await t.test(at, async t => {
      const s = await world(t); s.people(3); slow(s, 56 * SECOND); const {DB} = s.env, sign = crypto.subtle.sign; let once = true;
      const jump = by => { if (once && s.sent.length === 1) { once = false; s.set(s.now + by); s.alerts = {[ZONE]: [gale()]}; } };
      if (at === 'the hash of the address') t.mock.method(crypto.subtle, 'sign', async function (...a) { jump(5 * SECOND); return sign.apply(crypto.subtle, a); });
      else s.env.DB = {...DB, prepare: q => { if (/INTO weekend_sent/.test(q)) jump(5 * SECOND); return DB.prepare(q); }};
      await s.tick(FIVE); assert.equal(once, false); assert.equal(s.sent.length, 1);
    });
  });
  await t.test('noon on Friday', async t => {
    const s = await world(t); s.people(3); s.alerts = {[ZONE]: [gale()]}; await s.run(pacific(FRI, 11, 30)); await s.yes((await s.waiting())[0]); slow(s, 40 * SECOND); await s.tick(pacific(FRI, 12) - 30 * SECOND); assert.equal(s.sent.length, 1);
  });
});
test('the removal log and the way to Graham are both down: neither is forgotten', async t => {
  const s = await world(t); await people(s, 'pat', 'bea'); await s.tick(FIVE); s.bucketDown = true; const tell = plugs.tellGraham, at = s.now; plugs.tellGraham = async () => { throw Error('down'); };
  assert.equal((await s.tick_('pat', false)).status, 200); await s.send(s.link(s.sent.find(m => m.To.startsWith('bea'))), {method: 'POST', who: null, form: ''}); assert.deepEqual(s.rows('weekend_email').map(r => [!!r.ended_at, r.unnoted]), [[true, 'untold'], [true, 'untold']]);
  plugs.tellGraham = tell; const said = () => s.told.filter(w => /removal log/.test(w)).length; await s.tick(FIVE + 15 * MINUTE); assert.equal(said(), 1); await s.tick(FIVE + 30 * MINUTE); await s.tick(FIVE + 45 * MINUTE); const often = said(); assert.ok(often <= 2, 'he is told once for each'); await s.tick(FIVE + 60 * MINUTE); assert.equal(said(), often);
  s.bucketDown = false; await s.tick(FIVE + 75 * MINUTE); const people_ = s.notes.map(n => n.split('/')).filter(n => n[2] === 'person'); assert.equal(people_.length, 2); assert.ok(people_.every(n => Number(n[5]) === at), 'with the time it happened'); assert.ok(s.rows('weekend_email').every(r => r.unnoted === null));
  await s.tick(FIVE + 90 * MINUTE); assert.equal(s.notes.filter(n => n.split('/')[2] === 'person').length, 2);
});
test('a slow run hands on after a minute, and the next one reads what is posted, and the clock, again', async t => {
  await t.test('a gale comes while the first letter goes, and no other run has seen it', async t => {
    const s = await world(t); s.people(4); let once = true; s.onFetch = async url => { if (once && url.endsWith('/email')) { once = false; s.alerts = {[ZONE]: [gale()]}; s.set(s.now + 6 * MINUTE); } };
    await s.tick(FIVE); assert.equal(s.sent.length, 1); assert.ok(s.told.some(w => /Gale Warning/.test(w))); assert.equal((await s.waiting()).length, 1);
  });
  await t.test('noon passes on Friday', async t => {
    const s = await world(t); s.people(4); s.alerts = {[ZONE]: [gale()]}; await s.run(pacific(FRI, 11, 30)); await s.yes((await s.waiting())[0]);
    let once = true; s.onFetch = async url => { if (once && url.endsWith('/email')) { once = false; s.set(pacific(FRI, 12, 1)); } }; await s.tick(pacific(FRI, 11, 45)); assert.equal(s.sent.length, 1);
  });
  await t.test('nothing changes: everybody gets his', async t => { const s = await world(t); s.people(6); s.onFetch = async url => { if (url.endsWith('/email')) s.set(s.now + MINUTE + 1000); }; await s.tick(FIVE); assert.equal(s.sent.length, 6); assert.equal(new Set(s.to()).size, 6); });
});
test('what is posted goes back to what it was, with the same forecast: the earlier yes is no yes to that, and the letter in between doesn\'t go', async t => {
  const s = await world(t), one = [gale()], two = [gale(), notice('Small Craft Advisory', ZONE, pacific(SAT, 9), pacific(SAT, 21))]; s.people(2); s.built = FIVE; s.bar = bars(pacific(THU, 16), 'No Restrictions', 'No Restrictions'); const numbers = [];
  for (const [i, alerts] of [one, two].entries()) { s.alerts = {[ZONE]: alerts}; await s.tick(FIVE + i * 15 * MINUTE); const [n] = await s.waiting(); numbers.push(n); assert.equal((await s.yes(n)).status, 303); if (!i) s.set(s.now + 10 * MINUTE); }
  s.set(s.now + 6 * MINUTE); s.alerts = {[ZONE]: one}; await s.tick(FIVE + 30 * MINUTE); assert.deepEqual(s.sent, []); const [n] = await s.waiting(); assert.ok(n > numbers[1]); assert.equal((await s.waiting())[0], n, 'looking again makes no other text');
  await s.yes(n); await s.tick(FIVE + 45 * MINUTE); assert.equal(s.sent.length, 2); assert.ok(s.sent.every(m => !/Small Craft/.test(m.Subject + m.TextBody)));
});
test('he reads the line about the offer in both languages, with its address, before he says yes, with the text itself and not only once for all', async t => {
  const s = await world(t); await s.signIn('eva'); await s.tick_('eva', true, 'morro-bay', 'es'); s.alerts = {[ZONE]: [gale()]}; plugs.consent = {path: '/made-up', seats: async () => true};
  Object.assign(s.env, {TRIP_LIMITS_FROM: '2027-03-01T00:00:00-08:00', TRIP_OFFER: JSON.stringify([{plan: 'annual', price: 1, ends: 'P12M', from: '2027-03-01', until: null}])});
  await s.tick(FIVE); const [n] = await s.waiting(), shown = (await s.page()).text.split('<section>').at(-1).replaceAll('&#39;', "'").replaceAll('&quot;', '"').replaceAll('&amp;', '&'); await s.yes(n); await s.tick(FIVE + 15 * MINUTE);
  const parts = s.sent[0].TextBody.split('\n\nUnsubscribe: ')[0].split('\n\n'); assert.ok(parts.some(p => /^A la venta ahora: .*https:/.test(p))); for (const part of parts) assert.ok(shown.includes(part), part); assert.match(shown, /On sale now: [^<]*https:/);
});
test('only one of the two forecasts: no letter says it is the higher of two', async t => {
  for (const source of ['gfs_global', 'ecmwf_ifs025', 'ncep_gfswave016', 'ecmwf_wam']) await t.test('without ' + source, async t => {
    const s = await world(t); s.people(1); s.without = source; await s.run(pacific(THU, 19)); assert.deepEqual(s.sent, []); s.without = null; await s.tick(pacific(THU, 19, 15)); assert.equal(s.sent.length, 1); assert.doesNotMatch(s.sent[0].TextBody, /No complete forecast/);
  });
});
test('an untick or unsubscribe is in the removal log before it is in the database', async t => {
  const s = await world(t); await people(s, 'pat', 'bea'); await s.tick(FIVE); const {DB} = s.env, stop = () => { s.env.DB = {...DB, prepare: q => { if (/^UPDATE weekend_email SET ended_at/.test(q)) throw Error('the Worker has stopped'); return DB.prepare(q); }}; };
  stop(); assert.notEqual((await s.tick_('pat', false)).status, 200); await s.send(s.link(s.sent.find(m => m.To.startsWith('bea'))), {method: 'POST', who: null, form: ''}); s.env.DB = DB;
  assert.equal(s.notes.filter(n => n.split('/')[2] === 'person').length, 2);
});
test('nobody to tell: it is off, box and all', async t => { const s = await world(t); s.people(1); plugs.tellGraham = null; assert.equal((await s.send('/api/email-link')).data.weekend, undefined); await s.run(pacific(FRI, 12)); assert.deepEqual(s.sent, []); });

test('an entrance restriction holds Morro Bay and not Port San Luis', async t => {
  const s = await world(t); s.people(1); s.people(1, 'port-san-luis'); s.bar = bars(pacific(THU, 14), 'Restricted', '30 FT'); await s.run(FIVE); assert.deepEqual(s.to(), ['person-port-san-luis-0000@example.com']);
  const [n] = await s.waiting(); await s.yes(n); await s.tick(FIVE + 15 * MINUTE); assert.equal(s.sent.length, 2); assert.match(s.sent[1].Subject, /^Coast Guard entrance restriction/); assert.match(linesOf(s.sent[1])[0], /RESTRICTS boats 30 ft or less/);
});

test('the words need his yes once, kept the same way', async t => {
  const s = await world(t, undefined, {yes: false}); await s.graham(); s.people(2); await s.run(pacific(THU, 17, 30)); assert.deepEqual(s.sent, []); assert.equal(s.told.length, 1); assert.match(s.told[0], /words of the weekend letter/);
  const [n] = await s.waiting(); await s.yes(n); await s.tick(pacific(THU, 17, 45)); assert.equal(s.sent.length, 2); assert.deepEqual(await s.waiting(), []);
  s.sql.exec("UPDATE weekend_text SET posted='other words' WHERE kind='words'"); const before = s.sent.length; await s.tick(FIVE + 7 * 24 * HOUR); assert.equal(s.sent.length, before, 'other words need another yes');
});
test('the words need his yes: he can\'t be told: it is tried again', async t => { const s = await world(t, undefined, {yes: false}); s.people(1); let tries = 0; plugs.tellGraham = async () => { if (++tries < 3) throw Error('pat@example.com'); }; await s.run(pacific(THU, 13)); assert.equal(tries, 3); });

test('an address that came back or complained gets none, and the letter before it is not sent again', async t => {
  const s = await world(t); s.people(3); await s.tick(FIVE); for (const type of ['HardBounce', 'SpamComplaint']) assert.equal((await s.status(s.postmark.bounce(s.sent[type === 'HardBounce' ? 0 : 1], type))).status, 200);
  const before = s.sent.length, tries = s.postmark.tries(); await s.run(pacific(THU, 19)); assert.equal(s.sent.length, before); await s.tick(FIVE + 7 * 24 * HOUR); assert.deepEqual(s.to().slice(before), [s.sent[2].To]); assert.equal(s.postmark.tries(), tries + 1);
});
test('an address that came back: Postmark is busy or says no: no second letter that week', async t => { const s = await world(t), before = s.postmark.tries(); s.people(3); s.postmark.next('busy', 'inactive address'); await s.run(pacific(THU, 19)); assert.equal(s.sent.length, 1); assert.equal(s.postmark.tries(), before + 3); });

test('no run asks more of the database than the free plan allows; how many letters go in one, and how long 500 take', async t => {
  const s = await world(t); s.people(500); s.runs.length = 0; await s.tick(FIVE); assert.equal(s.sent.length, 500); assert.equal(new Set(s.to()).size, 500); assert.ok(Math.max(...s.runs.map(r => r.queries)) <= D1_QUERIES, String(Math.max(...s.runs.map(r => r.queries))));
  t.diagnostic(`500 letters in ${s.runs.length} runs, the fullest with ${Math.max(...s.runs.map(r => r.queries))} queries`); assert.ok(!s.logs.some(l => /failed/i.test(l)), s.logs.find(l => /failed/i.test(l)));
});
test('no run asks more than the free plan allows, with the offer, and a text he has released', async t => {
  const s = await world(t); s.people(40); s.alerts = {[ZONE]: [gale()]}; plugs.consent = {path: '/made-up', seats: async () => true}; Object.assign(s.env, {TRIP_LIMITS_FROM: '2027-03-01T00:00:00-08:00', TRIP_OFFER: JSON.stringify([{plan: 'annual', price: 1, ends: 'P12M', from: '2027-03-01', until: null}])});
  await s.tick(FIVE); await s.yes((await s.waiting())[0]); s.runs.length = 0; await s.tick(FIVE + 15 * MINUTE); assert.equal(s.sent.length, 40); assert.ok(s.sent.every(m => /On sale now/.test(m.TextBody))); assert.ok(Math.max(...s.runs.map(r => r.queries)) <= D1_QUERIES); t.diagnostic(`40 letters in ${s.runs.length} runs`);
});

test('what was agreed is stored with its words, version and time; it goes with the account, and what must outlast a restore is noted', async t => {
  const s = await world(t), id = await s.signIn('eva'); await s.tick_('eva', true, 'morro-bay', 'es'); let [row] = s.rows('weekend_email');
  assert.deepEqual([row.account, row.port, row.language, row.version, row.agreed_at, row.ended_at], [id, 'morro-bay', 'es', 'weekend-1', new Date(s.now).toISOString(), null]); assert.match(row.words, /^Envíenme el pronóstico del fin de semana los jueves\n/);
  for (const [body, status] of [[{on: true, port: 'san-diego', version: 'weekend-1'}, 400], [{on: true, port: 'morro-bay', version: 'weekend-0'}, 409], [{on: 'yes', port: 'morro-bay', version: 'weekend-1'}, 400]]) assert.equal((await s.send('/api/weekend-email', {method: 'POST', who: 'eva', body})).status, status);
  assert.equal((await s.send('/api/weekend-email', {method: 'POST', who: null, body: {on: true, port: 'morro-bay', version: 'weekend-1'}})).status, 401); assert.equal(s.rows('weekend_email').length, 1);
  await s.tick(FIVE); const told = (await s.send('/api/privacy', {who: 'eva'})).data.weekend_email; assert.deepEqual([told.agreed.length, told.agreed[0].port, told.sent.length, told.sent[0].week], [1, 'morro-bay', 1, THU]);
  await s.send(s.link(s.sent[0]), {method: 'POST', who: null, form: ''}); assert.ok(s.rows('weekend_email')[0].ended_at, 'the box is unticked too');
  assert.deepEqual(s.notes.map(n => n.split('/')).map(([where, , kind, , change]) => [where, kind, change]), [['skippercast', 'person', 'out'], ['skippercast', 'email', 'out']]); assert.ok(!s.notes.join().includes('@'));
  await t.test('after a restore: what the log says is made again', async () => {
    await s.signIn('pat'); await s.tick_('pat', true); s.set(s.now + MINUTE); await s.tick_('pat', false); assert.equal(s.rows('weekend_email').filter(r => r.ended_at).length, 2); assert.equal(s.notes.length, 3);
    s.sql.exec('DELETE FROM email_stop'); s.sql.exec('UPDATE weekend_email SET ended_at=NULL'); const {weekendAgain} = await import('../server/weekend.ts'), {reapply} = await import('../server/shared/removals/removals.ts');
    const bucket = {list: async () => ({objects: s.notes.map(key => ({key})), truncated: false})}; await reapply(bucket, 'skippercast', s.now - HOUR, weekendAgain(s.env)); assert.equal(s.rows('email_stop').length, 1); assert.equal(s.rows('weekend_email').filter(r => r.ended_at).length, 2);
    s.set(s.now + MINUTE); await s.tick_('pat', true); await reapply(bucket, 'skippercast', s.now - HOUR, weekendAgain(s.env)); assert.equal(s.rows('weekend_email').filter(r => !r.ended_at).length, 1, 'a later tick stays'); s.sql.exec("DELETE FROM weekend_email WHERE account<>'" + id + "'");
  });
  const before = s.rows('weekend_email').map(one => one.id);
  assert.equal((await s.send('/api/privacy', {method: 'DELETE', who: 'eva'})).status, 200); [row] = s.rows('weekend_email'); assert.ok(s.rows('weekend_email').every(one => !before.includes(one.id)), 'no email row leads from the tick to an address'); assert.match(row.account, /^closed-/); assert.ok(row.closed_at); assert.deepEqual(s.rows('weekend_sent'), []);
  await s.tick(pacific(SAT, 9) + 4 * 366 * 24 * HOUR); assert.deepEqual(s.rows('weekend_email'), []);
});
test('the removal log: the bucket is down: it counts all the same, and a person is told', async t => { const s = await world(t); await people(s, 'pat'); s.bucketDown = true; assert.equal((await s.tick_('pat', false)).status, 200); assert.ok(s.rows('weekend_email')[0].ended_at); assert.ok(s.told.some(w => /removal log/.test(w))); });

test('a link that was cut short changes nothing, and a link that was sent works when everything is off', async t => {
  const s = await world(t); s.people(1); await s.tick(FIVE); const link = s.link(s.sent[0]);
  for (const bad of [link.slice(0, -1), link.slice(0, -10) + '0000000000']) assert.equal((await s.send(bad, {method: 'POST', who: null, form: ''})).status, 404); assert.deepEqual(s.rows('email_stop'), []);
  delete s.env.WEEKEND_EMAIL; s.env.EMAIL_NOTICE_LIVE = 'false'; const page = await s.send(link, {who: null}); assert.equal(page.status, 200); assert.match(page.headers.get('Content-Security-Policy'), /form-action 'self'/); assert.equal((await s.send(link, {method: 'POST', who: null, form: ''})).status, 200); assert.equal(s.rows('email_stop').length, 1);
});
