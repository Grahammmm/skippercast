#!/usr/bin/env node
// The staging Worker's Wrangler config, and the guard that refuses anything of production's (docs/staging.md).
// Offline: never calls Cloudflare.
//   node scripts/staging/plan.mjs plan <commit> <d1-database-id> [out]   write the config, then check it
//   node scripts/staging/plan.mjs check <commit> <d1-database-id> [file] check the file again, just before it is used
//   node scripts/staging/plan.mjs secrets <out>                          the Worker's keys, from BP_TEST_* only
// The config comes from the same code as production's (scripts/wrangler_config.mjs). The guard then holds it to
// a list: every name staging uses is written out here, and whatever isn't on the list is refused.
import {readFileSync, writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {pathToFileURL} from 'node:url';
import {deployConfig} from '../wrangler_config.mjs';
import {STAGING_BINDINGS, STAGING_SECRETS, STAGING_VARS} from '../../server/staging.ts';
import {isStagingOrigin} from '../../server/staging-outside.ts';

export const WORKER = 'skippercast-staging';
/** The second one. The first, `skippercast-staging`, ran steps under numbers they no longer have, so it can't take today's; it stays as it was. */
export const DATABASE = 'skippercast-staging-2';
/** What the live site has switched off and staging tries: the stand-in terms, with the trip page and the records behind them, and the free limits. Nobody real reads either here. The fleet is on as on the live site: the admin's safety page opens with it. The public pages are on for their site map, which lists the boats' pages. */
export const SWITCHES = Object.freeze({TERMS_STAND_IN: 'true', TRIP_LIMITS_FROM: '2026-12-27T00:00-08:00', FLEET_ENABLED: 'true', PUBLIC_PAGES_ENABLED: 'true'});
export const BUCKET = 'skippercast-feeds-staging';
/** Private: no page serves it. An erase keeps the copy of the do-not-collect list there and clears the boat's photos; without it none finishes. */
export const PRIVATE_BUCKET = 'skippercast-private-staging';
export const QUEUES = Object.freeze(['skippercast-trip-checks-staging', 'skippercast-trip-checks-dlq-staging']);
/** R2 reads a day before the Worker degrades (server/cost-ceiling.ts): at most 3.1 of the 10 million free ones a month. */
export const READS_A_DAY = '100000';
export const OUT = 'wrangler.staging.json';   // generated; gitignored
export const NO_DATABASE = '00000000-0000-0000-0000-000000000000';
const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');

export class Refused extends Error {}
const refuse = text => { throw new Refused(`Staging refused: ${text}`); };

// Every production name, read from production's own files, so a name added there is refused here the same day.
const everything = deployConfig(read('wrangler.jsonc'), NO_DATABASE, 'skippercast-feeds', 'skippercast.com,www.skippercast.com', {queues: true, analytics: true, advisor: true});
export const PRODUCTION = Object.freeze({
  worker: everything.name,
  databases: everything.d1_databases.map(d => d.database_name),
  // The last two are never bound: the private backups, and the map previews' bucket in the live account.
  buckets: [...everything.r2_buckets.map(b => b.bucket_name), 'skippercast-backups', 'skippercast-feeds-stage'],
  queues: everything.queues.consumers.map(q => q.queue),
  datasets: everything.analytics_engine_datasets.map(d => d.dataset),
  domains: everything.routes.map(r => r.pattern),
  subdomain: 'g4651',                        // the live account's own workers.dev name (docs/cloudflare.md)
});
/** Every secret and variable name the production deploy reads (.github/workflows/deploy-cloudflare.yml). */
export const PRODUCTION_SETTINGS = Object.freeze([...new Set([...read('.github/workflows/deploy-cloudflare.yml')
  .matchAll(/\b(?:secrets|vars)\.([A-Z][A-Z0-9_]*)/g)].map(m => m[1]))].sort());

const names = new Set([PRODUCTION.worker, ...PRODUCTION.databases, ...PRODUCTION.buckets, ...PRODUCTION.queues, ...PRODUCTION.datasets]);
function production(value, at = 'config') {
  if (typeof value === 'string') {
    if (at === 'config.vars.IDENTITY_PROVIDER') return;   // "skippercast" here is the kind of sign-in, not the Worker
    if (names.has(value)) refuse(`${at} names production's ${value}`);
    if (/(^|[^a-z0-9-])skippercast\.com\b/i.test(value) || new RegExp(`\\b${PRODUCTION.subdomain}\\.workers\\.dev\\b`, 'i').test(value)) refuse(`${at} names production's address`);
  } else if (value && typeof value === 'object') for (const [key, inner] of Object.entries(value)) production(inner, `${at}.${key}`);
}

const TOP = ['name', 'main', 'compatibility_date', 'workers_dev', 'preview_urls', 'assets', 'd1_databases', 'r2_buckets', 'queues',
  'vars', 'ratelimits', 'triggers', 'observability', 'upload_source_maps'];
const only = (what, found, allowed) => { for (const name of found) if (!allowed.includes(name)) refuse(`${what} ${name} is not one staging may have`); };

/** Throws unless `config` is staging's and nothing else. `databaseId` is the id found in the test account. */
export function guard(config, databaseId) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) refuse('the config is not an object');
  production(config);
  if (config.name !== WORKER) refuse(`the Worker must be ${WORKER}`);
  if ('routes' in config || 'route' in config) refuse('staging has no route and no domain');
  if ('account_id' in config) refuse('the account comes from the test key only, never from a file');
  only('setting', Object.keys(config), TOP);
  if (config.workers_dev !== true || config.preview_urls !== false) refuse('staging answers at its one workers.dev address only');
  const [db, ...dbs] = config.d1_databases ?? [], buckets = [{binding: 'FEEDS', bucket_name: BUCKET}, {binding: 'ADVISOR_MEDIA', bucket_name: PRIVATE_BUCKET}];
  if (dbs.length || !isDeepStrictEqual(db, {binding: 'DB', database_name: DATABASE, database_id: databaseId, migrations_dir: 'drizzle'})) refuse(`the only database is ${DATABASE}, with the id found in the test account`);
  if (!isDeepStrictEqual(config.r2_buckets, buckets)) refuse(`the only buckets are ${BUCKET} and ${PRIVATE_BUCKET}`);
  const queues = config.queues ?? {};
  only('queue setting', Object.keys(queues), ['producers', 'consumers']);
  if (!isDeepStrictEqual(queues.producers, [{queue: QUEUES[0], binding: 'TRIP_QUEUE'}])) refuse(`the only queue staging sends to is ${QUEUES[0]}`);
  if (!isDeepStrictEqual((queues.consumers ?? []).map(q => q.queue), QUEUES) || queues.consumers.some(q => q.dead_letter_queue !== undefined && q.dead_letter_queue !== QUEUES[1])) refuse(`the only queues staging reads are ${QUEUES.join(' and ')}`);
  only('binding', [config.assets?.binding, ...(config.ratelimits ?? []).map(r => r.name)], STAGING_BINDINGS);
  if (!isDeepStrictEqual(config.triggers, {crons: ['*/15 * * * *']})) refuse('the only timer is every 15 minutes');
  only('variable', Object.keys(config.vars ?? {}), [...STAGING_VARS, 'STAGING_ORIGIN']);
  if ('STAGING_ORIGIN' in config.vars && !isStagingOrigin(config.vars.STAGING_ORIGIN)) refuse('the trip link origin must be the staging Worker address');
  for (const [name, value] of Object.entries(SWITCHES)) if (config.vars[name] !== value) refuse(`the switch ${name} must be ${value}`);
  if (config.vars.BOAT_LOOKUP_ENABLED !== 'false') refuse('the paid boat lookup stays off');
  if (config.vars.COST_CEILING_R2_READS_PER_DAY !== READS_A_DAY) refuse(`R2 reads stop at ${READS_A_DAY} a day`);
  if (!/^[0-9a-f]{40}$/.test(config.vars.STAGING_COMMIT ?? '')) refuse('the commit is not a full one');
  return config;
}

export function stagingConfig(commit, databaseId, text = read('wrangler.jsonc'), origin) {
  const config = deployConfig(text, databaseId, BUCKET, '', {queues: true});
  delete config.$schema;
  config.name = WORKER;
  config.main = 'scripts/staging/entry.mjs';
  config.preview_urls = false;
  // Every answer passes the wrapper, so every page carries the test-copy line.
  config.assets.run_worker_first = true;
  config.d1_databases[0].database_name = DATABASE;
  // By itself: the live site's setting for it would bring the advisor's queues and settings too.
  config.r2_buckets.push({binding: 'ADVISOR_MEDIA', bucket_name: PRIVATE_BUCKET});
  for (const queue of [...config.queues.producers, ...config.queues.consumers]) {
    queue.queue += '-staging';
    if (queue.dead_letter_queue) queue.dead_letter_queue += '-staging';
  }
  config.vars = {...config.vars, ...SWITCHES, BOAT_LOOKUP_ENABLED: 'false', COST_CEILING_R2_READS_PER_DAY: READS_A_DAY, STAGING_COMMIT: commit};
  if (origin !== undefined) config.vars.STAGING_ORIGIN = origin;
  return guard(config, databaseId);
}

/** Refuses a job that was handed any production setting. The two Cloudflare names are Wrangler's own; the workflow fills them from BP_TEST_*. */
export function guardEnvironment(environ) {
  for (const name of PRODUCTION_SETTINGS) if (environ[name] && !['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'].includes(name)) refuse(`this job was given production's ${name}`);
}

/** Refuses any Worker secret that isn't one of staging's four. */
export const guardSecrets = found => only('secret', found, STAGING_SECRETS);

export function stagingSecrets(environ) {
  const out = {};
  for (const name of STAGING_SECRETS) out[name] = environ[`BP_TEST_${name}`] || refuse(`BP_TEST_${name} is missing`);
  guardSecrets(Object.keys(out));
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, first, second, file = OUT] = process.argv.slice(2);
  const origin = process.env.STAGING_ORIGIN;
  try {
    guardEnvironment(process.env);
    if (command === 'plan') writeFileSync(file, JSON.stringify(stagingConfig(first, second, undefined, origin), null, 2) + '\n');
    if (command === 'plan' || command === 'check') {
      const config = guard(JSON.parse(readFileSync(file, 'utf8')), second);
      if (config.vars.STAGING_COMMIT !== first) refuse('the config is for another commit');
      if (config.vars.STAGING_ORIGIN !== origin) refuse('the config is for another staging address');
      console.log(`Staging config ${file} is staging's only: ${WORKER}, ${DATABASE}, ${BUCKET}, ${PRIVATE_BUCKET}, ${QUEUES.join(', ')}`);
    } else if (command === 'secrets' && first) writeFileSync(first, JSON.stringify(stagingSecrets(process.env)), {mode: 0o600});
    else refuse('use plan, check or secrets');
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
