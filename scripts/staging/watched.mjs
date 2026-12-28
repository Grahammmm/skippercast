#!/usr/bin/env node
// Plays two safety failures through on the real staging address, by its real timer (docs/staging.md, "The watched-trip proof"):
//   node scripts/staging/watched.mjs <address>
// Also shown on the way: the link of a message, opened signed out (K-14), and that nothing left staging. It takes up to four hours, because a member has 45 minutes to hear of a warning.
// Everything here is made up: four people, three trips, letters that go into staging's own database, one gale warning and one bar report. It tidies up at the end, also after a failure.
// Needs WRANGLER, wrangler.staging.json and the test account's key: only a job on staging's own branches has them.
import {execFileSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {DATABASE, OUT} from './plan.mjs';
import {address, signUp, Unproven} from './prove.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE, ZONE = 'America/Los_Angeles';
const NWS = 'https://api.weather.gov/alerts/active', BAR = 'https://www.weather.gov/source/pqr/barcams/AllBars.xml';
const TESTS = ['evening', 'night', 'feed', 'recovery', 'surf', 'before', 'after', 'all'];
const PROMISE = /WITHIN your limits/, WITHDRAWN = /Any earlier call on this trip is withdrawn/;
const fail = text => { throw new Unproven(`Staging's watched trips: ${text}`); };
const quote = value => `'${String(value).replaceAll("'", "''")}'`;
/** Hour and day in Morro Bay. */
const local = at => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).formatToParts(at).map(x => [x.type, x.value])); return {date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute)}; };
const clockOf = at => new Intl.DateTimeFormat('en-US', {timeZone: ZONE, weekday: 'short', hour: 'numeric', minute: '2-digit'}).format(at);

/** `sql(text)`: runs one statement on staging's database and gives its rows. `now` and `wait`: the clock, which the test simulates. */
export async function watched({site, fetcher = fetch, sql, now = Date.now, wait = sleep, log = console.log, run = String(Date.now())}) {
  const people = {}, mail = name => `${name}-${run}@example.com`;
  const until = async (what, look, most) => { for (const end = now() + most; ;) { const found = await look(); if (found) return found; if (now() >= end) fail(`${what}: not within ${Math.round(most / MINUTE)} minutes`); await wait(MINUTE); } };
  const letters = (name, after = 0) => sql(`SELECT at,subject,body FROM staging_letters WHERE address=${quote(mail(name))} AND at>=${after} ORDER BY at,rowid`);
  const plant = (url, type, body) => sql(`INSERT INTO staging_outside(url,type,body,until) VALUES(${quote(url)},${quote(type)},${quote(body)},${now() + 6 * HOUR}) ON CONFLICT(url) DO UPDATE SET type=excluded.type,body=excluded.body,until=excluded.until`);
  const warnings = features => plant(NWS, 'application/geo+json', JSON.stringify({type: 'FeatureCollection', updated: new Date(now()).toISOString(), features}));
  const bar = (status, words) => { const {date, hour, minute} = local(now()), [y, m, d] = date.split('-').map(Number); return plant(BAR, 'text/xml', `<barXML><barstatus><name>Morro Bay</name><time>${m}/${d}/${y} ${hour}:${String(minute).padStart(2, '0')}:00</time><status>${status}</status><restrictions>${words}</restrictions><remarks>MADE UP.</remarks></barstatus></barXML>`); };
  const page = async (path, headers = {}, init = {}) => { const r = await fetcher(site + path, {redirect: 'manual', signal: AbortSignal.timeout(20_000), ...init, headers: {'Accept-Language': 'en', ...headers}}); return {status: r.status, text: await r.text(), headers: r.headers}; };
  const boat = (extra) => ({region: 'morro-bay', species: 'reef', travel_mode: 'boat', boat_length_ft: 18, wind_limit: 30, gust_limit: 40, sea_limit: 10, chop_limit: null, morning_hour: null, carries: 'first', ...extra});
  const avila = {point: 'avila', launch_point: 'port-san-luis-launch'}, harbor = {point: 'central', launch_point: 'morro-bay-public-launch'};

  /** Ends what a run made up, also one that was cut off. Somebody else's stop stays. */
  async function tidy() {
    await sql("UPDATE safety_stop SET open=NULL,cause='The staging proof ended.',restarted_at=at WHERE open='stopped' AND trip_id IN (SELECT t.id FROM trips t JOIN users u ON u.id=t.owner WHERE u.display_name LIKE 'Staging launch %' OR u.display_name LIKE 'Staging harbor %')");
    for (const table of ['staging_outside', 'staging_deaf', 'staging_letters']) await sql(`DELETE FROM ${table}`);
  }
  async function person(name, trip) {
    const who = await signUp(site, `Staging ${name} ${run}`, fetcher), [row] = await sql(`SELECT id FROM users WHERE display_name=${quote(`Staging ${name} ${run}`)}`);
    if (!row) fail(`${name} isn't in staging's database`);
    people[name] = {...who, id: row.id};
    const terms = await who.ask('/api/terms');
    if ((await who.ask('/api/terms', 'POST', {version: terms.json?.version, lang: 'en'})).status !== 201) fail(`${name} can't accept the terms`);
    if (!trip) return;
    await sql(`INSERT INTO account_email(user_id,email,verified_at) VALUES(${quote(row.id)},${quote(mail(name))},${quote(new Date(now()).toISOString())})`);
    const saved = await who.ask('/api/trips', 'POST', trip);
    if (saved.status !== 201) fail(`${name}'s trip isn't saved (${saved.status} ${saved.json?.error ?? ''})`);
    people[name].trip = saved.json.id;
  }
  const toldWithin = name => until(`${name}'s message with "within"`, async () => {
    const said = (await letters(name)).at(-1);
    if (said && !PROMISE.test(said.body)) fail(`${name} was told something else than "within", so today's forecast doesn't allow this proof: ${said.subject}`);
    return said;
  }, 40 * MINUTE);

  /** One failure, from the stop to the restart. */
  async function stopped(which, from, most, link, cookie) {
    const stop = await until(`the stop after the ${which} failure`, async () => (await sql("SELECT s.id,s.at,s.seen,(SELECT group_concat(DISTINCT c.which) FROM safety_check c WHERE c.stop_id=s.id AND c.state='failed') AS found FROM safety_stop s WHERE s.open='stopped'"))[0], most);
    if (!String(stop.found).split(',').includes(which)) fail(`the stop is for ${stop.found}, not for the ${which}`);
    log(`${clockOf(stop.at)}  STOP, ${which}: ${stop.seen}`);
    const shown = await page(link, {Cookie: cookie});
    if (PROMISE.test(shown.text) || !WITHDRAWN.test(shown.text)) fail('the trip page still shows the call, or doesn\'t say that it is withdrawn');
    log(`${clockOf(now())}  The page of another member's trip says that the call is withdrawn, ${Math.round((now() - stop.at) / MINUTE)} minutes after the stop.`);
    const back = await until('the message that takes the call back', async () => (await letters('witness', stop.at)).find(l => /withdrawn/i.test(l.body)), 40 * MINUTE);
    log(`${clockOf(back.at)}  The other member's letter takes it back, ${Math.round((back.at - stop.at) / MINUTE)} minutes after the stop.`);
    if (Math.max(back.at, now()) - from > 2 * HOUR || back.at - stop.at > HOUR) fail('it took more than an hour');
    if ((await letters('witness', stop.at)).some(l => PROMISE.test(l.body))) fail('a message with "within" went out after the stop');

    const boss = people.boss, safety = async (path, body) => boss.ask('/api/admin/safety' + path, body ? 'POST' : 'GET', body);
    const early = await safety('/restart', {id: stop.id, cause: 'Made up: tried before the tests.'});
    if (early.status !== 409) fail(`a restart without the tests answered ${early.status}, not 409`);
    // Tests need a time after the last failure, and never one ahead.
    await wait(MINUTE);
    const at = new Date(now() - 1000).toISOString();
    if ((await safety('/tests', {arrived: Object.fromEntries(TESTS.map(t => [t, at]))})).status !== 200) fail('the staged tests can\'t be written down');
    const again = await safety('/restart', {id: stop.id, cause: `Made up: the ${which} failure of the staging proof.`});
    if (again.status !== 200 || again.json?.stop) fail(`no restart (${again.status} ${again.json?.error ?? ''})`);
    log(`${clockOf(now())}  A restart was refused without the tests. With them it started again. (Their times are made up: no real phone was used.)`);
    return stop;
  }

  try {
    await tidy();
    const [open] = await sql("SELECT id FROM safety_stop WHERE open IS NOT NULL");
    if (open) fail('a stop stands already');
    await warnings([]); await bar('No Restrictions', 'NONE');
    // The launch is a full hour away with at least one timer run before it that can say "within".
    const t = now(), launch = Math.ceil((t + 35 * MINUTE) / HOUR) * HOUR, l = local(launch), later = local(t + 60 * HOUR), next = local(t + 40 * HOUR);
    await person('boss'); await sql(`UPDATE users SET role='admin' WHERE id=${quote(people.boss.id)}`);
    await person('launch', boat({...avila, date: l.date, start_hour: l.hour, end_hour: (l.hour + 4) % 24}));
    await person('harbor', boat({...harbor, date: next.date, start_hour: 6, end_hour: 13}));
    await person('witness', boat({...avila, date: later.date, start_hour: 8, end_hour: 12}));
    await toldWithin('launch');
    // Whatever he is told first: a restriction has to reach him also after a "we can't call it".
    await until('the harbor member\'s first message', async () => (await letters('harbor'))[0], 40 * MINUTE);
    const first = await toldWithin('witness');
    log(`${clockOf(now())}  Three members have their first letter, two of them "within". Nothing left staging.`);

    // K-14: the link of that message, by somebody who isn't signed in.
    const link = /skippercast\.com(\/t\/[\w-]+)/.exec(first.body)?.[1] ?? fail('the message has no link');
    const closed = await page(link);
    if (closed.status !== 200 || PROMISE.test(closed.text)) fail(`the page answers ${closed.status}, or shows the result before the terms are ticked`);
    if (!/noindex/.test(closed.headers.get('X-Robots-Tag') ?? '') || closed.text.includes(`Staging witness ${run}`) || closed.text.includes(mail('witness'))) fail('the page names the member, or can be found by a search');
    const version = /name="terms" value="([^"]+)"/.exec(closed.text)?.[1] ?? fail('the page doesn\'t ask for the terms');
    const tick = await page(link + '/terms', {'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-origin', Origin: site}, {method: 'POST', body: new URLSearchParams({terms: version}).toString()});
    const cookie = (tick.headers.getSetCookie?.()[0] ?? '').split(';')[0];
    if (tick.status !== 303 || !cookie) fail(`the terms aren't taken (${tick.status})`);
    if (!PROMISE.test((await page(link, {Cookie: cookie})).text)) fail('the ticked page doesn\'t show the result');
    await page(link + '/cancel', {Cookie: cookie});
    if (!(await sql(`SELECT enabled FROM trips WHERE id=${quote(people.witness.trip)}`))[0]?.enabled) fail('opening the page stopped the watch');
    log(`${clockOf(now())}  The link of a message, opened signed out: numbers first, the result only after the terms, no name, not for search engines.`);

    // Failure 1: a gale warning that has been out for 50 minutes, a launch, and a member who can't be reached.
    await sql(`INSERT OR IGNORE INTO staging_deaf(address) VALUES(${quote(mail('launch'))})`);
    const sent = new Date(now() - 50 * MINUTE).toISOString();
    await warnings([{properties: {status: 'Actual', messageType: 'Alert', event: 'Gale Warning', geocode: {UGC: ['PZZ645']}, sent, effective: sent, onset: sent, ends: new Date(launch + 6 * HOUR).toISOString(), expires: new Date(launch + 6 * HOUR).toISOString()}}]);
    log(`${clockOf(now())}  A made-up gale warning. The member who launches at ${clockOf(launch)} can't be reached.`);
    await stopped('launch', launch, launch - now() + HOUR, link, cookie);
    await warnings([]);
    await until('the call after the restart', async () => PROMISE.test((await page(link, {Cookie: cookie})).text), 40 * MINUTE);
    log(`${clockOf(now())}  After the restart the page shows a call again.`);

    // Failure 2: the Coast Guard restricts the entrance, and 45 minutes later no way has taken a message that names it.
    await sql(`INSERT OR IGNORE INTO staging_deaf(address) VALUES(${quote(mail('harbor'))})`);
    await bar('Restricted', '20 FT'); const from = now();
    log(`${clockOf(from)}  A made-up restriction for boats of 20 ft and shorter. The member with the 18 ft boat can't be reached.`);
    const second = await stopped('restriction', from, 100 * MINUTE, link, cookie);
    if (second.at - from < 44 * MINUTE) fail('the second stop came before the 45 minutes were over');
    log('Both failures stopped the calls and withdrew them within the hour, and both times it started again. Nothing is on sale on staging, so the closed sale itself is shown by the tests only.');
  } finally {
    await tidy();
    for (const [name, {ask}] of Object.entries(people)) { const gone = await ask('/api/privacy', 'DELETE', {confirmed: true}); if (gone.status !== 200) log(`${name} isn't deleted (${gone.status})`); }
  }
}

/** One statement through Wrangler, on the database that wrangler.staging.json names. As a command: a file would close the database for a moment. */
function wranglerSql() {
  const once = text => { const out = execFileSync(process.env.WRANGLER, ['d1', 'execute', DATABASE, '--remote', '--yes', '--json', '--config', OUT, '--command', text], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 24, timeout: 60_000}); return JSON.parse(out.slice(out.indexOf('[')))[0].results ?? []; };
  return async text => {
    // A read may be asked again. A write that got no answer may have been done.
    for (let left = /^SELECT/.test(text) ? 3 : 1; ;) {
      try { return once(text); } catch { if (!--left) fail(`the database didn't answer "${text.split(' ').slice(0, 3).join(' ')}"`); await sleep(20_000); }
    }
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (!process.env.WRANGLER) fail('WRANGLER is missing');
    await watched({site: address(process.argv[2]), sql: wranglerSql()});
  } catch (error) {
    // The address is hidden in the public job log, and an unexpected error could repeat it.
    console.error(`::error::${error instanceof Unproven ? error.message : `Staging's watched trips stopped: unexpected ${error.name}`}`);
    process.exitCode = 1;
  }
}
