#!/usr/bin/env node
// Makes the daily truth check (server/truth-check.ts) fail once on the real staging address, by its own timer (docs/staging.md, "The forced red morning"):
//   node scripts/staging/truth.mjs <address> run <mark>      the proof; <mark>: a new random UUID
//   node scripts/staging/truth.mjs <address> clear <mark>    takes away what the run with that mark has left when it was cut off
// It needs a green result of today. It takes one species out of staging's own copy of the season rules, takes today's result away, and the next quarter hour
// has to say red and name the species. Then the live rules come back, the timer has to find them green again, and today's own result is put back. 20 to 50 minutes, between 5 am and 10 pm Pacific.
import {isDeepStrictEqual} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {TEST_FEEDS} from '../../server/staging.ts';
import {api, approve, counter, inspect} from './account.mjs';
import {database, storage} from './erase.mjs';
import {BUCKET, guardEnvironment, Refused} from './plan.mjs';
import {address, Unproven} from './prove.mjs';
import {isMark} from './watched.mjs';

const MINUTE = 60_000;
/** The whole file of the region's season rules, as the Worker finds it in its bucket. */
export const RULES = 'data/regions/morro-bay/latest.json';
export const SPECIES = 'halibut';
/** The app looks at the switch once a minute. A timer run that takes longer makes the proof fail; the clean-up does not rest on it. */
const SETTLED = 2 * MINUTE;
const fail = text => { throw new Unproven(`Staging's truth check: ${text}`); };
const quote = value => value === null ? 'NULL' : typeof value === 'number' ? String(value) : `'${String(value).replaceAll("'", "''")}'`;
const wall = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
const pacific = at => { const [day, time] = wall.format(at).split(', '); return {day, time}; };
const NAMED = `No answer at all: ${SPECIES[0].toUpperCase()}${SPECIES.slice(1)}.`;

/** What a run of this proof wrote into the switch: its mark, and today's own result as it was. Null: somebody else's, or none. A bucket that can't be read throws. */
async function marked(feeds) {
  const text = await feeds.get(TEST_FEEDS);
  try { const mark = JSON.parse(text); return isMark(mark?.run) && mark.truth?.day ? mark : null; } catch { return null; }
}
/**
 * Takes away what a run has made, also when it was cut off, and nothing else: its rules, then its result, the switch with the mark last. Without `run`: what any run
 * has left. The day's own result comes back as it was, a tap too. A timer run that is still going on can't change it: the app never writes over a finished result.
 */
export async function clear({sql, feeds}, run) {
  const mark = await marked(feeds);
  if (!mark || (run && mark.run !== run)) return false;
  await feeds.remove(RULES);   // without a file of its own staging reads the live one, also while the switch is on
  await sql(`INSERT OR REPLACE INTO truth_checks(${Object.keys(mark.truth).join(',')}) VALUES(${Object.values(mark.truth).map(quote).join(',')})`, true);
  await feeds.remove(TEST_FEEDS);
  return true;
}

/** `sql`, `feeds`: staging's database and bucket (scripts/staging/erase.mjs). `salesFrom`: the app's own. `now` and `wait`: the clock, which the test simulates. */
export async function forced({site, run, sql, feeds, salesFrom, fetcher = fetch, now = Date.now, wait = sleep, log = console.log}) {
  if (!isMark(run)) fail('a run needs a mark of its own');
  const {day, time} = pacific(now()), read = async path => { const r = await fetcher(site + path, {signal: AbortSignal.timeout(30_000)}); if (r.status !== 200) fail(`staging answers ${r.status}`); return r.json(); };
  if (time < '05:00' || time > '22:00') fail('the check runs from 5 am, and this needs an hour before midnight');
  const version = async () => (await read('/deploy.json')).commit, commit = await version();
  const today = async () => (await sql(`SELECT * FROM truth_checks WHERE day=${quote(day)} AND finished_at IS NOT NULL`))[0];
  const until = async (what, look, minutes) => { for (const end = now() + minutes * MINUTE; ;) { const found = await look(); if (found) return found; if (now() >= end) fail(`${what}: not within ${minutes} minutes`); await wait(MINUTE); } };
  const says = r => `${r.green ? 'green' : 'red'}, ${r.answered} of ${r.total} answered, finished ${pacific(Date.parse(r.finished_at)).time}`;
  // The jobs of this proof wait for each other, so what is left here is of one that was cut off.
  if (await clear({sql, feeds})) log('A run before this one was cut off. What it had left is taken away.');
  const green = await until("today's result", today, 20);
  if (!green.green) fail(`today's own result is red (${green.answered} of ${green.total}), so a red one would prove nothing`);
  if (await feeds.get(TEST_FEEDS) !== null || await feeds.get(RULES) !== null) fail("somebody else's made-up feeds are there");
  log(`${pacific(now()).time}  Today's own check, commit ${commit}: ${says(green)}.`);
  let failure = null;
  try {
    const rules = await read('/feeds/' + RULES);
    if (!rules?.regulations?.species?.[SPECIES]) fail(`the live rules have no ${SPECIES}`);
    delete rules.regulations.species[SPECIES];
    await feeds.put(TEST_FEEDS, {run, truth: green});
    await feeds.put(RULES, rules);
    await until('staging reads the rules without the species', async () => { const served = await read('/feeds/' + RULES); return served?.regulations?.species && !served.regulations.species[SPECIES]; }, 10);
    await wait(SETTLED);
    await sql(`DELETE FROM truth_checks WHERE day=${quote(day)} AND finished_at=${quote(green.finished_at)}`, true);
    log(`${pacific(now()).time}  ${SPECIES} is out of staging's rules, and today's result is gone. The timer has to make a new one.`);
    const red = await until('a new result', today, 35), misses = JSON.parse(red.misses);
    if (red.green || red.answered * 100 >= 95 * red.total) fail(`the check says ${says(red)} without the species`);
    if (!red.message?.includes(NAMED) || !red.message.startsWith('SkipperCast is not selling.')) fail("the message doesn't name the species or the stop");
    if (!misses.some(m => m.species === SPECIES)) fail("the misses don't name the species");
    // The app's own rule on these two results, with a made-up tap that is written nowhere: nothing is on sale on staging.
    const yesterday = pacific(Date.parse(`${day}T12:00:00Z`) - 24 * 60 * MINUTE).day, tap = {opened_at: green.finished_at};
    if (!salesFrom([{...green, ...tap}], now()).open) fail('the green result would not sell, so the red one stops nothing');
    const stopped = salesFrom([{...green, day: yesterday, ...tap}, red], now());
    if (stopped.open || stopped.start) fail('the red result would sell, or a tap could start it');
    log(`${pacific(now()).time}  FORCED RED by staging's timer: ${says(red)}. Not selling, and a tap can't start it: ${stopped.why}`);
    log(`          Its message: ${JSON.stringify(red.message)}`);
    await feeds.remove(RULES);
    await wait(SETTLED);
    await sql(`DELETE FROM truth_checks WHERE day=${quote(day)} AND finished_at=${quote(red.finished_at)}`, true);
    const again = await until('a result with the live rules', today, 35);
    // After 6 am the check asks from tomorrow on, so the number of trips can be another one.
    if (!again.green) fail(`with the live rules again the check says ${says(again)}`);
    if (await version() !== commit) fail('another version was put there in between');
    log(`${pacific(now()).time}  GREEN AGAIN with the live rules: ${says(again)}.`);
  } catch (error) { failure = error; }
  // A failure of the clean-up doesn't hide the first one. The job's last step does it again.
  try { await clear({sql, feeds}, run); } catch (error) { log('What this run made up could not be taken away.'); failure ??= error; }
  if (failure) throw failure;
  if (!isDeepStrictEqual(await today(), green)) fail("today's own result isn't as it was");
  log(`${pacific(now()).time}  Nothing of this run is left, and today's own result is back as it was.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    guardEnvironment(process.env);
    const [, , given, what, run] = process.argv, site = address(given), {CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token} = process.env;
    if (!isMark(run) || !['run', 'clear'].includes(what)) fail('say run or clear, and the mark of the run');
    // The build puts these two there; the rule for sales reads neither. Loaded before anything is asked, so a failure here has touched nothing.
    globalThis.REGIONS ??= {}; globalThis.DEPLOYMENT ??= {};
    const {salesFrom} = await import('../../server/truth-check.ts');
    const timed = (url, init) => fetch(url, {...init, signal: AbortSignal.timeout(30_000)}), call = api(account, token, timed);
    await approve(account, call, counter(account, token, timed));
    const {database: id, buckets} = await inspect(call);
    if (!id || !buckets.includes(BUCKET)) fail("staging's database or its bucket isn't there");
    const world = {sql: database(call, id), feeds: storage(account, token, BUCKET, timed)};
    if (what === 'clear') { await clear(world, run); console.log('Nothing of this proof is left.'); }
    else await forced({...world, site, run, salesFrom});
  } catch (error) {
    // The address is hidden in the public job log, and an unexpected error could repeat it.
    console.error(`::error::${error instanceof Unproven || error instanceof Refused ? error.message : `Staging's truth check stopped: unexpected ${error.name}`}`);
    process.exitCode = 1;
  }
}
