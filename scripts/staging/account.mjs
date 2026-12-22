#!/usr/bin/env node
// The staging account (docs/staging.md): checks that the test key opens the test account and nothing else, then
// makes staging's database, bucket and queues if they are missing. All checks come before the first write.
//   node scripts/staging/account.mjs prepare        prints the database id (and writes id= to GITHUB_OUTPUT)
//   node scripts/staging/account.mjs address        prints staging's address (hidden in a public job log)
// Reads the account and token from CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN, which the workflow fills
// from BP_TEST_*. Prints names only.
import {appendFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {BUCKET, DATABASE, PRODUCTION, QUEUES, Refused, WORKER, guardEnvironment, guardSecrets} from './plan.mjs';

const refuse = text => { throw new Refused(`Staging refused: ${text}`); };

/** One Cloudflare API call. `may` lists the statuses that mean "nothing there" or "not allowed", answered as null. */
export function api(account, token, fetcher = fetch) {
  if (!/^[0-9a-f]{32}$/.test(account ?? '') || !token) refuse('the test account id or its token is missing');
  return async (what, path, {method = 'GET', body, may = []} = {}) => {
    const response = await fetcher(`https://api.cloudflare.com/client/v4${path.replace('{account}', account)}`, {method, redirect: 'error',
      headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'}, ...(body ? {body: JSON.stringify(body)} : {})});
    const answer = await response.json().catch(() => null);
    if (response.ok && answer?.success) return answer.result;
    if (may.includes(response.status)) return null;
    // Cloudflare's own error codes only: its messages can repeat an id.
    refuse(`Cloudflare answered ${response.status} when asked to ${what} (codes ${(answer?.errors ?? []).map(e => Number(e.code)).join(', ') || 'none'}). docs/staging.md, "If the first deploy stops", says what that means`);
  };
}

/** Everything the account holds that staging cares about. Reads only; throws if it isn't the test account. */
export async function inspect(call) {
  const subdomain = (await call('read the account\'s workers.dev name', '/accounts/{account}/workers/subdomain', {may: [404]}))?.subdomain;
  if (!subdomain) refuse('the test account has no workers.dev name yet. Open Workers & Pages once in its dashboard, then run this again');
  if (subdomain === PRODUCTION.subdomain) refuse('this is the live account');
  const workers = (await call('list Workers', '/accounts/{account}/workers/scripts')).map(w => w.id);
  const other = workers.filter(id => !id.endsWith('-staging'));
  if (other.length) refuse(`this isn't the test account: it runs ${other.slice(0, 5).join(', ')}`);
  // The test token has no domain rights, so a refusal here is expected.
  const zones = await call('list domains', '/zones?account.id={account}', {may: [400, 401, 403]}) ?? [];
  if (zones.length) refuse(`this isn't the test account: it holds the domain ${zones[0].name}`);
  const databases = await call('list databases', '/accounts/{account}/d1/database?per_page=1000');
  const buckets = (await call('list buckets', '/accounts/{account}/r2/buckets?per_page=1000')).buckets.map(b => b.name);
  const queues = (await call('list queues', '/accounts/{account}/queues?per_page=100')).map(q => q.queue_name);
  const live = [...databases.map(d => d.name).filter(n => PRODUCTION.databases.includes(n)), ...buckets.filter(n => PRODUCTION.buckets.includes(n)), ...queues.filter(n => PRODUCTION.queues.includes(n))];
  if (live.length) refuse(`this isn't the test account: it holds production's ${live.join(', ')}`);
  // A key typed into the dashboard stays through every deploy, so it is looked for each time.
  if (workers.includes(WORKER)) guardSecrets((await call('list the staging Worker\'s keys', `/accounts/{account}/workers/scripts/${WORKER}/secrets`)).map(s => s.name));
  return {subdomain, database: databases.find(d => d.name === DATABASE)?.uuid, bucket: buckets.includes(BUCKET), queues: QUEUES.filter(q => queues.includes(q))};
}

/** Makes what is missing, after every check has passed. Returns the database id. */
export async function prepare(call, log = console.log) {
  const found = await inspect(call);
  let id = found.database;
  if (!id) { id = (await call('make the database', '/accounts/{account}/d1/database', {method: 'POST', body: {name: DATABASE}})).uuid; log(`Made the database ${DATABASE}`); }
  if (!found.bucket) { await call('make the bucket', '/accounts/{account}/r2/buckets', {method: 'POST', body: {name: BUCKET}}); log(`Made the bucket ${BUCKET}`); }
  for (const queue_name of QUEUES) if (!found.queues.includes(queue_name)) { await call('make a queue', '/accounts/{account}/queues', {method: 'POST', body: {queue_name}}); log(`Made the queue ${queue_name}`); }
  return id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    guardEnvironment(process.env);
    const call = api(process.env.CLOUDFLARE_ACCOUNT_ID, process.env.CLOUDFLARE_API_TOKEN), command = process.argv[2];
    const output = line => { if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line + '\n'); else console.log(line); };
    if (command === 'prepare') output(`id=${await prepare(call)}`);
    else if (command === 'address') {
      const {subdomain} = await inspect(call);
      // The repository's job logs are public and staging's address isn't: GitHub hides it from here on.
      if (process.env.GITHUB_ACTIONS === 'true') console.log(`::add-mask::${subdomain}`);
      output(`site=https://${WORKER}.${subdomain}.workers.dev`);
    } else refuse('use prepare or address');
  } catch (error) {
    // Anything but our own sentence could repeat a value, so only its kind is shown.
    console.error(`::error::${error instanceof Refused ? error.message : `Staging stopped: unexpected ${error.name}`}`);
    process.exitCode = 1;
  }
}
