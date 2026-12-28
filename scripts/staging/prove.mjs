#!/usr/bin/env node
// Proves on the real staging address what no test on our own computers can (docs/staging.md):
//   node scripts/staging/prove.mjs trip <address>         a trip saved on staging is there, and the live site doesn't take that sign-in
//   node scripts/staging/prove.mjs plant <address> <file> writes the live forecast with a made-up run into <file>
//   node scripts/staging/prove.mjs feed <address> test <file>  staging shows that very run, and the live site doesn't
//   node scripts/staging/prove.mjs feed <address> live    staging shows the live site's run again
// Holds no key. It only reads the live site. The made-up person it signs up on staging is deleted at the end.
import {readFileSync, writeFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {LIVE_SITE} from '../../server/staging.ts';
import {SoftwareAuthenticator} from '../../tests/fixtures/software-authenticator.mjs';

export class Unproven extends Error {}
const fail = text => { throw new Unproven(`Staging proof: ${text}`); };
const FEED = '/feeds/conditions/latest.json', MADE_UP = 'made-up-';
export function address(site) {
  if (!/^https:\/\/skippercast-staging\.[a-z0-9-]+\.workers\.dev$/.test(site ?? '')) fail('that is not the staging address');
  return site;
}

/** Signs a made-up person up with a passkey. `ask`: a request in that person's name, to staging unless another address is given. */
export async function signUp(site, name, fetcher = fetch) {
  let cookie = '';
  const ask = async (path, method = 'GET', body, base = site) => {
    const response = await fetcher(base + path, {method, redirect: 'manual', signal: AbortSignal.timeout(20_000),
      headers: {Accept: 'application/json', ...(cookie && {Cookie: cookie}), ...(method !== 'GET' && {Origin: base, 'Content-Type': 'application/json'})}, ...(body && {body: JSON.stringify(body)})});
    const text = await response.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return {status: response.status, json, text, cookies: response.headers.getSetCookie()};
  };
  const person = {display_name: name};
  const options = await ask('/api/auth/register/options', 'POST', person);
  if (!options.json?.challenge) fail(`no passkey can be made (${options.status})`);
  const signed = await ask('/api/auth/register/verify', 'POST', {...person, response: await new SoftwareAuthenticator().create(options.json, site)});
  cookie = signed.cookies[0]?.split(';')[0] ?? '';
  if (signed.status !== 201 || !cookie) fail(`the passkey isn't accepted (${signed.status})`);
  return {ask};
}
/** A made-up person saves a trip, and it is looked for on both sites. */
export async function trip(site, fetcher = fetch, now = Date.now()) {
  const {ask} = await signUp(site, 'Staging Proof', fetcher);
  try {
    // The terms are on here, and not on the live site: the tick comes first, as in the app.
    const terms = await ask('/api/terms');
    if (!terms.json?.version) fail(`the terms aren't asked (${terms.status})`);
    const ticked = await ask('/api/terms', 'POST', {version: terms.json.version, lang: 'en'});
    if (ticked.status !== 201) fail(`the terms aren't accepted (${ticked.status})`);
    const date = new Date(now + 16 * 3600_000).toISOString().slice(0, 10);   // tomorrow, on a Pacific day
    const saved = await ask('/api/trips', 'POST', {region: 'morro-bay', point: 'central', species: 'reef', date, start_hour: 7, end_hour: 13, wind_limit: 15, gust_limit: 20, sea_limit: 6, carries: 'first'});
    const id = saved.json?.id;
    if (saved.status !== 201 || !id) fail(`the trip isn't saved (${saved.status})`);
    if (!(await ask('/api/trips')).json?.trips?.some(t => t.id === id)) fail("the saved trip isn't on staging");
    const live = await ask('/api/trips', 'GET', undefined, LIVE_SITE);
    if (live.status !== 401 || live.text.includes(id)) fail(`the live site answered ${live.status} to staging's person, not 401`);
  } finally {
    const gone = await ask('/api/privacy', 'DELETE', {confirmed: true});
    if (gone.status !== 200 || !gone.json?.deleted) fail(`the made-up person isn't deleted (${gone.status})`);
  }
  if ((await ask('/api/session')).json?.signedIn !== false) fail('the deleted person is still signed in');
  return "A person made with a passkey saved a trip on staging and saw it there. The live site doesn't take that person's sign-in. Both are deleted again.";
}

// If-Match goes past the live site's edge cache to what is stored (server/feeds.ts `positive`). Staging is asked the
// way a visitor asks.
const read = async (url, fetcher) => {
  const response = await fetcher(url, {signal: AbortSignal.timeout(20_000), headers: url.startsWith(LIVE_SITE) ? {'If-Match': '*'} : {}});
  if (!response.ok) fail(`${url.startsWith(LIVE_SITE) ? 'the live site' : 'staging'} answered ${response.status} for the forecast`);
  return {from: /^(?:W\/)?"(live|test)-/.exec(response.headers.get('ETag') ?? '')?.[1] ?? 'no mark', forecast: await response.json()};
};
export async function plant(fetcher = fetch, now = Date.now()) {
  return JSON.stringify({...(await read(LIVE_SITE + FEED, fetcher)).forecast, run_id: MADE_UP + now});
}
/** Waits until staging's forecast comes from `source`, then holds it against the live site's. */
export async function feed(site, source, planted, fetcher = fetch, {tries = 24, pause = 15_000} = {}) {
  if (!['live', 'test'].includes(source)) fail('say live or test');
  if (source === 'test' && !planted?.startsWith(MADE_UP)) fail('say which made-up run was planted');
  let last = '';
  for (let n = 0; n < tries; n++) {
    if (n) await wait(pause);
    // Staging first: the live site is asked after the made-up run is known to be out.
    const here = await read(site + FEED, fetcher), live = await read(LIVE_SITE + FEED, fetcher);
    if (String(live.forecast.run_id).startsWith(MADE_UP)) fail('THE LIVE SITE SHOWS THE MADE-UP FORECAST');
    const made = String(here.forecast.run_id).startsWith(MADE_UP);
    if (here.from === source && (source === 'test' ? here.forecast.run_id === planted : here.forecast.run_id && here.forecast.run_id === live.forecast.run_id)) {
      return source === 'test' ? "Staging shows the made-up forecast from its own bucket, and the live site doesn't." : 'Staging shows the live forecast again.';
    }
    last = `${here.from}, ${made ? 'a made-up run' : 'another run'}`;
  }
  fail(`staging's forecast didn't become ${source} in time (${last})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , command, site, more, file] = process.argv; address(site);
    if (command === 'trip') console.log(await trip(site));
    else if (command === 'plant' && more) writeFileSync(more, await plant());
    else if (command === 'feed') console.log(await feed(site, more, file && JSON.parse(readFileSync(file, 'utf8')).run_id));
    else fail('use trip, plant or feed');
  } catch (error) {
    // The address is hidden in the public job log, and an unexpected error could repeat it.
    console.error(`::error::${error instanceof Unproven ? error.message : `Staging proof stopped: unexpected ${error.name}`}`);
    process.exitCode = 1;
  }
}
