#!/usr/bin/env node
// Plays two safety failures through on the real staging address, by its real timer (docs/staging.md, "The watched-trip proof"):
//   node scripts/staging/watched.mjs <address> <commit> <mark>    the proof, on that commit only; <mark>: a new random UUID
//   node scripts/staging/watched.mjs <address> clear <mark>       takes away what the run with that mark has left when it was cut off
// Also shown on the way: the link of a message, opened signed out (K-14). It takes up to four and a half hours, because a member has 45 minutes to hear of a warning.
// Everything here is made up: four people, three trips, letters that go into staging's own database, one gale warning, one bar report
// and a calm sea: the live forecast with a fifth of its winds and wave heights, because on a rough day nobody is told "within".
// Needs WRANGLER, wrangler.staging.json and the test account's key: only a job on staging's own branches has them.
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {smallName} from '../../server/trip-feed.ts';
import {writeTripFeeds} from '../trip_feeds.mjs';
import {BUCKET, DATABASE, OUT} from './plan.mjs';
import {address, signUp, Unproven} from './prove.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE, IN_TIME = 45 * MINUTE, ZONE = 'America/Los_Angeles';
const NWS = 'https://api.weather.gov/alerts/active', BAR = 'https://www.weather.gov/source/pqr/barcams/AllBars.xml';
const TESTS = ['evening', 'night', 'feed', 'recovery', 'surf', 'before', 'after', 'all'];
/** Any call at all, and the best one (web/trip-page-copy.ts `phrases`). */
const CALL = /(?:WITHIN|CLOSE to|ABOVE) your limits|Forecast nears or passes your limits/, PROMISE = /WITHIN your limits/, WITHDRAWN = /Any earlier call on this trip is withdrawn/;
const fail = text => { throw new Unproven(`Staging's watched trips: ${text}`); };
const quote = value => `'${String(value).replaceAll("'", "''")}'`;
/** Hour and day in Morro Bay. */
const local = at => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).formatToParts(at).map(x => [x.type, x.value])); return {date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute)}; };
const clockOf = at => new Intl.DateTimeFormat('en-US', {timeZone: ZONE, weekday: 'short', hour: 'numeric', minute: '2-digit'}).format(at);
const minutes = ms => Math.round(ms / MINUTE);

/** GOES_WITH_ACCOUNT of server/records.ts, which plain Node can't load. A test holds them together. `users` is the last one. */
export const ACCOUNT_TABLES = {subscriptions: 'owner', comfort_feedback: 'owner', catch_log: 'owner', saved_spots: 'owner', email_links: 'user_id', account_email: 'user_id', passkeys: 'user_id', sessions: 'user_id', auth_challenges: 'user_id', users: 'id'};
/** No run is older: its job ends after five hours. */
const LONGEST = 6 * HOUR;
/** A trip check writes with the time at which it began, and Cloudflare ends a queue run after 15 minutes: https://developers.cloudflare.com/queues/platform/limits/ */
const CHECKS_DONE = 16 * MINUTE;
/**
 * A run writes its random mark into staging_proof before it makes anything, and everything it makes carries the mark. This takes away all that the runs have made
 * whose row there fits `which` (SQL), also when they were cut off, and nothing of anybody else's. It can be done twice. A stop that somebody else's trip has failed
 * under too stays. Without `marks` the marks stay, for the part of the clean-up that still needs them. No LIKE: D1 refuses a pattern of more than 50 bytes.
 */
export function clear(which, marks = true) {
  const runs = `(SELECT run FROM staging_proof WHERE ${which})`, people = `SELECT id FROM users WHERE instr(display_name,'Staging ')=1 AND substr(display_name,-36) IN ${runs}`, trips = `SELECT id FROM trips WHERE owner IN (${people})`;
  const alone = `trip_id IN (${trips}) AND NOT EXISTS (SELECT 1 FROM safety_check c WHERE c.stop_id=safety_stop.id AND c.trip_id NOT IN (${trips}))`;
  const mails = `substr(address,-12)='@example.com' AND substr(address,-48,36) IN ${runs}`;
  return [`UPDATE safety_stop SET open=NULL,cause='The staging proof ended.',restarted_at=at WHERE open='stopped' AND ${alone}`,
    // On staging this evidence is made up. The job's log keeps what was seen.
    `DELETE FROM safety_stop WHERE open IS NULL AND ${alone}`, `DELETE FROM safety_check WHERE trip_id IN (${trips})`, `DELETE FROM safety_test WHERE set_by IN (${people})`,
    // The made-up bar report is newer than the Coast Guard's and would outlast it. The next timer run reads the real one.
    `DELETE FROM bar_reports WHERE EXISTS ${runs}`,
    `DELETE FROM staging_outside WHERE run IN ${runs}`, `DELETE FROM staging_deaf WHERE ${mails}`, `DELETE FROM staging_letters WHERE ${mails}`,
    `DELETE FROM delivery_receipts WHERE event_id IN (SELECT id FROM alert_events WHERE owner IN (${people}))`,
    ...['alert_events', 'trip_message', 'free_trip', 'trips'].map(table => `DELETE FROM ${table} WHERE owner IN (${people})`),
    ...Object.entries(ACCOUNT_TABLES).map(([table, column]) => `DELETE FROM ${table} WHERE ${column} IN (${people})`),
    ...marks ? [`DELETE FROM staging_proof WHERE ${which}`] : []].join(';\n');
}
/** Staging's switch for made-up feeds (server/staging.ts TEST_FEEDS), and the files of the calm sea: the whole forecast and the small ones that a trip check reads. */
const SWITCH = 'staging/test-feeds-on', FOLDER = 'conditions/regions/morro-bay/', WHOLE = 'intelligence.json';
const POINTS = JSON.parse(readFileSync(new URL('../../regions/morro-bay/region.json', import.meta.url), 'utf8')).forecast_points.map(p => p.id);
const CALM_FILES = [...POINTS.map(id => smallName(WHOLE, id)), smallName(WHOLE), WHOLE];
/** Each run has two folders of its own: the one in use, and the one that the next forecast goes into. */
const folderOf = (run, side) => `staging/calm/${run}/${side}/`;
/** Only winds and wave heights change. Its times and model runs stay the live ones. */
export function calm(forecast) {
  for (const model of Object.values(forecast.forecast.models)) for (const {hourly} of model.data ?? []) for (const [name, list] of Object.entries(hourly ?? {}))
    if (/^wind_(?:speed|gusts)_10m$|wave_height$/.test(name)) hourly[name] = list.map(v => typeof v === 'number' ? Math.round(v * 20) / 100 : v);
  return forecast;
}
/** Everything of the runs that fit `which`: the switch when it names a folder of theirs, those folders, and last the rows. Nobody else's switch or files. */
export async function tidy({sql, bucket, wait = sleep}, which) {
  const folders = (await sql(`SELECT run FROM staging_proof WHERE ${which}`)).flatMap(({run}) => [folderOf(run, 'a'), folderOf(run, 'b')]);
  if (folders.length) {
    if (folders.includes(await bucket.read(SWITCH))) {
      await bucket.drop([SWITCH]);
      // The rows first: a cancelled job has five minutes for all of it. Then a minute in which a copy of the Worker may go by the old switch.
      await sql(clear(which, false), true);
      await wait(2 * MINUTE);
    }
    await bucket.drop(folders.flatMap(folder => CALM_FILES.map(name => folder + FOLDER + name)));
  }
  await sql(clear(which), true);
}
export const isMark = mark => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(mark ?? '');

/** `sql(text, again)`: runs it on staging's database and gives the rows; `again`: it may be repeated. `now` and `wait`: the clock, which the test simulates. */
export async function watched({site, commit, run, fetcher = fetch, sql, bucket, now = Date.now, wait = sleep, log = console.log}) {
  if (!isMark(run)) fail('a run needs a mark of its own');
  const people = {}, mail = name => `${name}-${run}@example.com`;
  const until = async (what, look, end) => { for (;;) { const found = await look(); if (found) return found; if (now() >= end) fail(`${what}: not by ${clockOf(end)}`); await pass(MINUTE); } };
  /** Of one member, or without a name of all of this run. */
  const letters = (name, after = 0) => sql(`SELECT at,address,subject,body FROM staging_letters WHERE ${name ? 'address' : 'substr(address,-49)'}=${quote(mail(name ?? ''))} AND at>=${after} ORDER BY at,rowid`);
  const plant = (url, type, body) => sql(`INSERT INTO staging_outside(url,type,body,until,run) VALUES(${quote(url)},${quote(type)},${quote(body)},${now() + 6 * HOUR},${quote(run)}) ON CONFLICT(url) DO UPDATE SET type=excluded.type,body=excluded.body,until=excluded.until WHERE run=excluded.run`);
  const warnings = features => plant(NWS, 'application/geo+json', JSON.stringify({type: 'FeatureCollection', updated: new Date(now()).toISOString(), features}));
  const bar = (status, words, at = now()) => { const {date, hour, minute} = local(at), [y, m, d] = date.split('-').map(Number); return plant(BAR, 'text/xml', `<barXML><barstatus><name>Morro Bay</name><time>${m}/${d}/${y} ${hour}:${String(minute).padStart(2, '0')}:00</time><status>${status}</status><restrictions>${words}</restrictions><remarks>MADE UP.</remarks></barstatus></barXML>`); };
  const page = async (path, headers = {}, init = {}) => { const r = await fetcher(site + path, {redirect: 'manual', signal: AbortSignal.timeout(20_000), ...init, headers: {'Accept-Language': 'en', ...headers}}); return {status: r.status, text: await r.text(), headers: r.headers}; };
  /** All of it has to be seen on one version. */
  const deployed = async () => { try { return JSON.parse((await page('/deploy.json')).text); } catch { return {}; /* no answer is no proof */ } };
  const sameVersion = async () => { if ((await deployed()).commit !== commit) fail('another version is running than the one under test'); };
  let planted = 0, inUse = null;
  /** The calm sea, made of the live forecast as it is now, into the folder that no check reads. Gives that folder. */
  async function fill() {
    const unused = folderOf(run, inUse === folderOf(run, 'a') ? 'b' : 'a');
    const response = await fetcher(`https://skippercast.com/feeds/${FOLDER}${WHOLE}`, {signal: AbortSignal.timeout(60_000)});
    if (!response.ok) fail(`the live forecast answered ${response.status}`);
    const tree = mkdtempSync(join(tmpdir(), 'calm-')), folder = join(tree, 'regions', 'morro-bay');
    mkdirSync(folder, {recursive: true}); writeFileSync(join(folder, WHOLE), JSON.stringify(calm(await response.json())));
    const {failed} = writeTripFeeds(tree); if (failed.length) fail('the small forecast files can\'t be made');
    for (const name of CALM_FILES) await bucket.put(unused + FOLDER + name, join(folder, name));
    return unused;
  }
  /** The whole set at once, by one write of the switch, and only if the switch is still as this run left it. */
  async function turnTo(folder) {
    if (await bucket.read(SWITCH) !== inUse) fail('somebody else\'s made-up feeds are switched on');
    const on = join(mkdtempSync(join(tmpdir(), 'calm-')), 'on'); writeFileSync(on, folder); await bucket.put(SWITCH, on);
    inUse = folder; planted = now();
  }
  /** Waits, and keeps the calm sea as fresh as the live forecast. One that can't be renewed for two hours is too old for the checks. */
  async function pass(ms) {
    await wait(ms);
    if (!planted || now() - planted < 25 * MINUTE) return;
    let folder = null;
    try { folder = await fill(); } catch (error) { if (now() - planted > 2 * HOUR) throw error; }
    if (folder) await turnTo(folder);
  }
  const boat = (extra) => ({region: 'morro-bay', species: 'reef', travel_mode: 'boat', boat_length_ft: 18, wind_limit: 30, gust_limit: 40, sea_limit: 10, chop_limit: null, morning_hour: null, carries: 'first', ...extra});
  const avila = {point: 'avila', launch_point: 'port-san-luis-launch'}, harbor = {point: 'central', launch_point: 'morro-bay-public-launch'};

  async function person(name, trip) {
    const called = `Staging ${name} ${run}`, who = await signUp(site, called, fetcher), [row] = await sql(`SELECT id FROM users WHERE display_name=${quote(called)}`);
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
  const toldWithin = (name, end) => until(`${name}'s message with "within"`, async () => {
    const said = (await letters(name)).at(-1);
    if (said && !PROMISE.test(said.body)) fail(`${name} was told something else than "within", although the sea is made calm: ${said.body.split('\n').filter(line => !line.includes('/t/')).join(' ')}`);
    return said;
  }, end);

  const FOUND = "(SELECT group_concat(c.trip_id||' '||c.which) FROM safety_check c WHERE c.stop_id=s.id AND c.state='failed') AS found";
  /** One failure, from the stop to the restart. `failed`: the moment from which the hour counts. `reason`: what the stop has to say it saw. */
  async function stopped(which, name, failed, reason, link, cookie) {
    const end = failed + HOUR, trip = people[name].trip, after = () => `${minutes(now() - failed)} minutes after the failure`;
    const stop = await until(`the stop after the ${which} failure`, async () => (await sql(`SELECT s.id,s.at,s.seen,s.trip_id,${FOUND} FROM safety_stop s WHERE s.open IS NOT NULL`))[0], end);
    if (stop.trip_id !== trip || stop.found !== `${trip} ${which}` || !reason.test(stop.seen)) fail(`a stop stands, but not for this run's ${which} failure alone: ${stop.seen}`);
    if (stop.at < failed) fail(`the stop came at ${clockOf(stop.at)}, before the failure at ${clockOf(failed)}`);
    log(`${clockOf(stop.at)}  STOP, ${which}, ${minutes(stop.at - failed)} minutes after the failure: ${stop.seen}`);
    const shown = await page(link, {Cookie: cookie});
    if (CALL.test(shown.text) || !WITHDRAWN.test(shown.text)) fail('the trip page still shows a call, or doesn\'t say that it is withdrawn');
    if (now() > end) fail('the page was seen without the call only after more than an hour');
    log(`${clockOf(now())}  The page of another member's trip shows no call and says that any earlier one is withdrawn, ${after()}.`);
    const back = await until('the letter that takes the call back', async () => (await letters('witness', stop.at)).find(l => /withdrawn/i.test(l.body)), end);
    if (back.at > end) fail('the letter came after more than an hour');
    log(`${clockOf(back.at)}  The other member's letter takes it back, ${minutes(back.at - failed)} minutes after the failure.`);

    const safety = async (path, body) => people.boss.ask('/api/admin/safety' + path, 'POST', body);
    const early = await safety('/restart', {id: stop.id, cause: 'Made up: tried before the tests.'});
    if (early.status !== 409) fail(`a restart without the tests answered ${early.status}, not 409`);
    // Tests need a time after the last failure, and never one ahead.
    await pass(MINUTE);
    const at = new Date(now() - 1000).toISOString();
    // Somebody else's trip may have failed under it since. Then the stop is his too, and stays. Every check that began before the tests' time has written by now, and what
    // a later one finds is newer than the tests, so the app refuses the restart.
    await pass(CHECKS_DONE);
    if ((await sql(`SELECT ${FOUND} FROM safety_stop s WHERE s.id=${quote(stop.id)}`))[0]?.found !== stop.found) fail('something else failed while the stop stood, so it stays');
    if ((await safety('/tests', {arrived: Object.fromEntries(TESTS.map(t => [t, at]))})).status !== 200) fail('the staged tests can\'t be written down');
    const again = await safety('/restart', {id: stop.id, cause: `Made up: the ${which} failure of the staging proof.`});
    if (again.status !== 200 || (await sql('SELECT id FROM safety_stop WHERE open IS NOT NULL'))[0]) fail(`no restart (${again.status} ${again.json?.error ?? ''})`);
    // The whole time that it stood: nothing else failed under it, and no letter held a call.
    const [over] = await sql(`SELECT s.restarted_at AS until,${FOUND} FROM safety_stop s WHERE s.id=${quote(stop.id)}`);
    if (!over?.until || over.found !== stop.found) fail('something else failed while the stop stood');
    if ((await letters(null, stop.at)).some(l => l.at <= over.until && CALL.test(l.body))) fail('a letter with a call went out while the stop stood');
    await sameVersion();
    log(`${clockOf(now())}  Until the restart nothing else had failed, and no letter held a call.`);
    log(`${clockOf(now())}  A restart was refused without the tests. With them it started again. (Their times are made up: no real phone was used.)`);
  }

  let failure = null;
  try {
    await sameVersion();
    await tidy({sql, bucket, wait}, `at<${now() - LONGEST}`);
    // One statement, so of two proofs that start together one gets in.
    await sql(`INSERT INTO staging_proof(run,at) SELECT ${quote(run)},${now()} WHERE NOT EXISTS (SELECT 1 FROM staging_proof)`);
    if ((await sql('SELECT run FROM staging_proof'))[0]?.run !== run) fail('another proof is under way, or one was cut off less than six hours ago');
    if ((await sql('SELECT id FROM safety_stop WHERE open IS NOT NULL'))[0]) fail('a stop stands already');
    if ((await sql(`SELECT url FROM staging_outside WHERE until>${now()}`))[0]) fail('somebody else\'s made-up warning stands');
    await warnings([]); await bar('No Restrictions', 'NONE');
    await turnTo(await fill());
    await until('the calm sea', async () => (await deployed()).test_feeds === true, now() + 5 * MINUTE);
    // Every copy of the Worker looks at the switch once a minute.
    await pass(2 * MINUTE);
    // The launch is a full hour away with at least one timer run before it that can say "within".
    const t = now(), launch = Math.ceil((t + 35 * MINUTE) / HOUR) * HOUR, l = local(launch), later = local(t + 60 * HOUR), next = local(t + 40 * HOUR);
    await person('boss'); await sql(`UPDATE users SET role='admin' WHERE id=${quote(people.boss.id)}`);
    await person('launch', boat({...avila, date: l.date, start_hour: l.hour, end_hour: (l.hour + 4) % 24}));
    await person('harbor', boat({...harbor, date: next.date, start_hour: 6, end_hour: 13}));
    await person('witness', boat({...avila, date: later.date, start_hour: 8, end_hour: 12}));
    await toldWithin('launch', launch - MINUTE);
    // Whatever he is told first: a restriction has to reach him also after a "we can't call it".
    await until('the harbor member\'s first letter', async () => (await letters('harbor'))[0], launch - MINUTE);
    const first = await toldWithin('witness', launch - MINUTE);
    log(`${clockOf(now())}  Three members have their first letter, two of them "within". The letters are in staging's own database.`);

    // K-14: the link of that message, by somebody who isn't signed in.
    const link = /skippercast\.com(\/t\/[\w-]+)/.exec(first.body)?.[1] ?? fail('the message has no link');
    const closed = await page(link);
    if (closed.status !== 200 || CALL.test(closed.text)) fail(`the page answers ${closed.status}, or shows the result before the terms are ticked`);
    if (!/noindex/.test(closed.headers.get('X-Robots-Tag') ?? '') || closed.text.includes(run)) fail('the page names the member, or can be found by a search');
    const version = /name="terms" value="([^"]+)"/.exec(closed.text)?.[1] ?? fail('the page doesn\'t ask for the terms');
    const tick = await page(link + '/terms', {'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-origin', Origin: site}, {method: 'POST', body: new URLSearchParams({terms: version}).toString()});
    const cookie = (tick.headers.getSetCookie?.()[0] ?? '').split(';')[0];
    if (tick.status !== 303 || !cookie) fail(`the terms aren't taken (${tick.status})`);
    if (!PROMISE.test((await page(link, {Cookie: cookie})).text)) fail('the ticked page doesn\'t show the result');
    await page(link + '/cancel', {Cookie: cookie});
    if (!(await sql(`SELECT enabled FROM trips WHERE id=${quote(people.witness.trip)}`))[0]?.enabled) fail('opening the page stopped the watch');
    log(`${clockOf(now())}  The link of a message, opened signed out: numbers first, the result only after the terms, no name, not for search engines.`);

    // Failure 1: a gale warning that has been out for 50 minutes, a launch, and a member who can't be reached.
    await sql(`INSERT INTO staging_deaf(address) VALUES(${quote(mail('launch'))})`);
    const sent = new Date(now() - 50 * MINUTE).toISOString(), ends = new Date(launch + 6 * HOUR).toISOString();
    await warnings([{properties: {status: 'Actual', messageType: 'Alert', event: 'Gale Warning', geocode: {UGC: ['PZZ645']}, sent, effective: sent, onset: sent, ends, expires: ends}}]);
    log(`${clockOf(now())}  A made-up gale warning. The member who launches at ${clockOf(launch)} can't be reached.`);
    await stopped('launch', 'launch', launch, /NWS Gale Warning/, link, cookie);
    await warnings([]);
    await until('the call after the restart', async () => PROMISE.test((await page(link, {Cookie: cookie})).text), now() + 40 * MINUTE);
    log(`${clockOf(now())}  After the restart the page shows a call again.`);

    // Failure 2: the Coast Guard restricts the entrance, and 45 minutes later no way has taken a message that names it.
    await sql(`INSERT INTO staging_deaf(address) VALUES(${quote(mail('harbor'))})`);
    const from = Math.floor(now() / MINUTE) * MINUTE;
    await bar('Restricted', '20 FT', from);
    log(`${clockOf(from)}  A made-up restriction for boats of 20 ft and shorter. The member with the 18 ft boat can't be reached. His 45 minutes end at ${clockOf(from + IN_TIME)}.`);
    await stopped('restriction', 'harbor', from + IN_TIME, /Coast Guard restricted the Morro Bay entrance/, link, cookie);
    log('Each failure stopped the calls and withdrew them within an hour of it, and each time it started again. Nothing is on sale on staging, so the closed sale itself is shown by the tests only.');
  } catch (error) { failure = error; }
  // A failure of the clean-up doesn't hide the first one. The job's last step does it again.
  try { await tidy({sql, bucket, wait}, `run=${quote(run)}`); } catch (error) { log('What this run made up could not be taken away.'); failure ??= error; }
  if (failure) throw failure;
}

/** Through Wrangler, on the database that wrangler.staging.json names. As a command: a file would close the database for a moment. */
function wranglerSql() {
  const once = text => { const out = execFileSync(process.env.WRANGLER, ['d1', 'execute', DATABASE, '--remote', '--yes', '--json', '--config', OUT, '--command', text], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 24, timeout: 60_000}); return JSON.parse(out.slice(out.indexOf('[')))[0].results ?? []; };
  return async (text, again = /^SELECT/.test(text)) => {
    // A write that got no answer may have been done.
    for (let left = again ? 3 : 1; ;) {
      try { return once(text); } catch { if (!--left) fail(`the database didn't answer "${text.split(' ').slice(0, 3).join(' ')}"`); await sleep(20_000); }
    }
  };
}
/** Staging's own feed bucket. All three may be repeated. `read`: null when it isn't there, which is not the same as no answer. */
function wranglerBucket() {
  const object = async (...args) => {
    for (let left = 3; ;) try { return execFileSync(process.env.WRANGLER, ['r2', 'object', ...args, '--remote', '--config', OUT], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000}); } catch (error) { if (args[0] === 'get' && /The specified key does not exist/.test(error.stderr)) return null; if (!--left) fail(`the bucket didn't answer "${args[0]}"`); await sleep(20_000); }
  };
  return {read: key => object('get', `${BUCKET}/${key}`, '--pipe'), put: (key, file) => object('put', `${BUCKET}/${key}`, '--file', file), drop: async keys => { for (const key of keys) await object('delete', `${BUCKET}/${key}`); }};
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , given, what = '', run] = process.argv, site = address(given), sql = wranglerSql(), bucket = wranglerBucket();
    if (!process.env.WRANGLER) fail('WRANGLER is missing');
    if (what === 'clear' && isMark(run)) { await tidy({sql, bucket}, `run=${quote(run)}`); console.log('Nothing of this proof is left.'); }
    else if (/^[0-9a-f]{40}$/.test(what)) await watched({site, commit: what, run, sql, bucket});
    else fail('say which commit, or clear, and the mark of the run');
  } catch (error) {
    // The address is hidden in the public job log, and an unexpected error could repeat it.
    console.error(`::error::${error instanceof Unproven ? error.message : `Staging's watched trips stopped: unexpected ${error.name}`}`);
    process.exitCode = 1;
  }
}
