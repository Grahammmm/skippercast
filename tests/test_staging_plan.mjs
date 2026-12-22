// Staging's plan and guard (docs/staging.md): the contract is that nothing of production's can be named, bound,
// written or handed to the staging Worker. Offline: the Cloudflare API is a small fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {ADVISOR_SECRETS, TRIP_QUEUES, deployConfig} from '../scripts/wrangler_config.mjs';
import {BUCKET, DATABASE, PRODUCTION, PRODUCTION_SETTINGS, QUEUES, WORKER, guard, guardEnvironment, guardSecrets, stagingConfig, stagingSecrets} from '../scripts/staging/plan.mjs';
import {api, inspect, prepare} from '../scripts/staging/account.mjs';
import {STAGING_SECRETS} from '../server/staging.ts';

const COMMIT = 'a'.repeat(40), ID = '12345678-1234-1234-1234-123456789abc', ACCOUNT = 'b'.repeat(32);
const text = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
const plan = () => stagingConfig(COMMIT, ID);
const refused = (change, why) => { const config = plan(); change(config); assert.throws(() => guard(config, ID), why); };

test('the staging plan holds exactly the expected names', () => {
  const config = plan();
  assert.deepEqual([config.name, config.d1_databases.map(d => d.database_name), config.r2_buckets.map(b => b.bucket_name), config.queues.producers.map(q => q.queue), config.queues.consumers.map(q => q.queue)],
    ['skippercast-staging', ['skippercast-staging'], ['skippercast-feeds-staging'], ['skippercast-trip-checks-staging'], ['skippercast-trip-checks-staging', 'skippercast-trip-checks-dlq-staging']]);
  assert.deepEqual(config.triggers.crons, ['*/15 * * * *']);
  assert.deepEqual([config.workers_dev, config.preview_urls, config.routes, config.account_id], [true, false, undefined, undefined]);
  assert.deepEqual(Object.keys(config.vars).sort(), ['BOAT_LOOKUP_ENABLED', 'BOAT_LOOKUP_GLOBAL_DAILY_LIMIT', 'COST_CEILING_R2_READS_PER_DAY', 'IDENTITY_PROVIDER', 'STAGING_COMMIT']);
});

test("making the staging plan leaves production's plan as it was", () => {
  const options = {queues: true, analytics: true, advisor: true}, production = () => JSON.stringify(deployConfig(text, ID, 'skippercast-feeds', 'skippercast.com', options));
  const before = production(), queues = JSON.stringify(TRIP_QUEUES);
  plan();
  assert.equal(production(), before);
  assert.equal(JSON.stringify(TRIP_QUEUES), queues);
});

// One named test for each production name, put in by hand where that kind of name goes.
test('refused: the production Worker', () => refused(c => { c.name = PRODUCTION.worker; }, /names production's skippercast/));
for (const name of PRODUCTION.databases) test(`refused: the production database ${name}`, () => refused(c => { c.d1_databases[0].database_name = name; }, /names production's/));
for (const name of PRODUCTION.buckets) test(`refused: the production bucket ${name}`, () => {
  refused(c => { c.r2_buckets[0].bucket_name = name; }, /names production's/);
  refused(c => { c.r2_buckets.push({binding: 'OTHER', bucket_name: name}); }, /names production's/);
});
for (const name of PRODUCTION.queues) test(`refused: the production queue ${name}`, () => {
  refused(c => { c.queues.producers[0].queue = name; }, /names production's/);
  refused(c => { c.queues.consumers[0].queue = name; }, /names production's/);
  refused(c => { c.queues.consumers[0].dead_letter_queue = name; }, /names production's/);
});
for (const dataset of PRODUCTION.datasets) test(`refused: the production dataset ${dataset}`, () => refused(c => { c.analytics_engine_datasets = [{binding: 'ANALYTICS', dataset}]; }, /names production's/));
for (const pattern of PRODUCTION.domains) test(`refused: the production domain ${pattern}`, () => {
  refused(c => { c.routes = [{pattern, custom_domain: true}]; }, /production's address/);
  refused(c => { c.route = `${pattern}/*`; }, /production's address/);
  refused(c => { c.vars.IDENTITY_PROVIDER = 'none'; c.vars.STAGING_COMMIT = `https://${pattern}`; }, /production's address/);
});
test("refused: the live account's workers.dev address", () => refused(c => { c.vars.STAGING_COMMIT = 'https://skippercast.g4651.workers.dev'; }, /production's address/));
for (const name of PRODUCTION_SETTINGS) test(`refused: the production setting ${name}`, () => {
  refused(c => { c.vars[name] = 'x'; }, new RegExp(`variable ${name} is not one staging may have`));
  assert.throws(() => guardSecrets([name]), new RegExp(`secret ${name} is not`));
  // Wrangler reads the test key under these two names; the workflow test holds their source to BP_TEST_.
  if (!['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'].includes(name)) assert.throws(() => guardEnvironment({[name]: 'x'}), new RegExp(`production's ${name}`));
});
test("the refused settings are read from production's own workflow", () => {
  for (const name of ['CLOUDFLARE_ACCOUNT_ID', 'VAPID_PRIVATE_KEY', 'META_PAGE_TOKEN', 'TWILIO_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'R2_PUBLISH_TOKEN', 'CUSTOM_DOMAINS', 'ENABLE_ADVISOR', 'EXTRA_ORIGINS']) assert.ok(PRODUCTION_SETTINGS.includes(name), name);
  assert.ok(PRODUCTION_SETTINGS.length > 50);
  for (const name of ADVISOR_SECRETS) assert.throws(() => guardSecrets([name]), /is not one staging may have/, name);
});

test('refused: a route, another domain, an account id, a second address', () => {
  refused(c => { c.routes = [{pattern: 'example.com', custom_domain: true}]; }, /no route and no domain/);
  refused(c => { c.route = 'example.com/*'; }, /no route and no domain/);
  refused(c => { c.account_id = ACCOUNT; }, /never from a file/);
  refused(c => { c.workers_dev = false; }, /one workers.dev address/);
  refused(c => { c.preview_urls = true; }, /one workers.dev address/);
});

test('refused: a binding nobody listed', () => {
  for (const key of ['kv_namespaces', 'services', 'ai', 'vectorize', 'hyperdrive', 'send_email', 'durable_objects', 'browser', 'tail_consumers', 'analytics_engine_datasets', 'env', 'build', 'unsafe', 'compatibility_flags'])
    refused(c => { c[key] = [{binding: 'NEW'}]; }, new RegExp(`setting ${key} is not one staging may have`));
  refused(c => { c.ratelimits.push({name: 'NEW', namespace_id: '9', simple: {limit: 1, period: 60}}); }, /binding NEW/);
  refused(c => { c.d1_databases.push({...c.d1_databases[0], binding: 'NEW'}); }, /only database/);
  refused(c => { c.r2_buckets.push({binding: 'NEW', bucket_name: 'new-staging'}); }, /only bucket/);
  refused(c => { c.queues.producers.push({queue: 'new-staging', binding: 'NEW'}); }, /only queue/);
  refused(c => { c.queues.consumers.push({queue: 'new-staging'}); }, /only queues/);
  refused(c => { c.vars.NEW = '1'; }, /variable NEW/);
  assert.throws(() => guardSecrets(['NEW']), /secret NEW/);
});

test('refused: a database id that is not the one found in the test account, another timer, the paid lookup', () => {
  refused(c => { c.d1_databases[0].database_id = '99999999-1234-1234-1234-123456789abc'; }, /id found in the test account/);
  refused(c => { c.triggers.crons.push('* * * * *'); }, /only timer/);
  refused(c => { c.vars.BOAT_LOOKUP_ENABLED = 'true'; }, /boat lookup/);
  refused(c => { delete c.vars.STAGING_COMMIT; }, /commit/);
});

test("a binding added to production's config is refused on staging until somebody lists it", () => {
  assert.throws(() => stagingConfig(COMMIT, ID, text.replace('"triggers"', '"kv_namespaces": [{"binding": "K", "id": "1"}], "triggers"')), /kv_namespaces/);
});

test("the Worker's keys come from the BP_TEST_ names only, and all four are needed", () => {
  const environ = Object.fromEntries(STAGING_SECRETS.map(name => [`BP_TEST_${name}`, `made-up-${name}`]));
  assert.deepEqual(Object.keys(stagingSecrets(environ)), ['PHONE_HASH_KEY', 'LINK_SIGNING_KEY', 'SESSION_SIGNING_KEY', 'TEST_CALLER_KEY']);
  for (const name of STAGING_SECRETS) assert.throws(() => stagingSecrets({...environ, [`BP_TEST_${name}`]: '', [name]: 'production'}), new RegExp(`BP_TEST_${name} is missing`));
});

/** A pretend account. `writes` records everything made in it. */
function account(holds = {}) {
  const state = {subdomain: 'made-up-test', workers: [], zones: null, databases: [], buckets: [], queues: [], secrets: [], ...holds}, writes = [];
  const fetcher = async (url, {method, body}) => {
    const path = new URL(url).pathname.replace(`/client/v4/accounts/${ACCOUNT}`, ''), answer = (result, status = 200) => Response.json({success: status === 200, result, errors: status === 200 ? [] : [{code: 10000, message: `private ${ACCOUNT}`}]}, {status});
    if (method === 'POST') {
      const made = JSON.parse(body); writes.push([path, made.name ?? made.queue_name]);
      return state.refuse === path ? answer(null, 403) : answer({uuid: ID});
    }
    if (path === '/workers/subdomain') return state.subdomain ? answer({subdomain: state.subdomain}) : answer(null, 404);
    if (path === '/workers/scripts') return answer(state.workers.map(id => ({id})));
    if (path === '/client/v4/zones') return state.zones ? answer(state.zones) : answer(null, 403);
    if (path === '/d1/database') return answer(state.databases.map(name => ({name, uuid: ID})));
    if (path === '/r2/buckets') return answer({buckets: state.buckets.map(name => ({name}))});
    if (path === '/queues') return answer(state.queues.map(queue_name => ({queue_name})));
    if (path === `/workers/scripts/${WORKER}/secrets`) return answer(state.secrets.map(name => ({name})));
    throw Error(`unexpected ${path}`);
  };
  return {call: api(ACCOUNT, 'made-up-token', fetcher), writes};
}
const quiet = () => {};

test('an empty test account gets one database, one bucket and two queues, and a second run makes nothing', async () => {
  const empty = account();
  assert.equal(await prepare(empty.call, quiet), ID);
  assert.deepEqual(empty.writes, [['/d1/database', DATABASE], ['/r2/buckets', BUCKET], ...QUEUES.map(name => ['/queues', name])]);
  const full = account({workers: [WORKER, 'agency-staging'], databases: [DATABASE], buckets: [BUCKET], queues: [...QUEUES], secrets: [...STAGING_SECRETS]});
  assert.equal(await prepare(full.call, quiet), ID);
  assert.deepEqual(full.writes, []);
});

for (const [what, holds, why] of [
  ['the live account, by its workers.dev name', {subdomain: 'g4651'}, /this is the live account/],
  ['an account that runs the production Worker', {workers: ['skippercast']}, /it runs skippercast/],
  ['an account that runs any Worker not ending in -staging', {workers: ['agency-staging', 'shop']}, /it runs shop/],
  ['an account with a domain', {zones: [{name: 'example.com'}]}, /holds the domain example.com/],
  ['an account with the production database', {databases: ['skippercast']}, /production's skippercast/],
  ...PRODUCTION.buckets.map(name => [`an account with the production bucket ${name}`, {buckets: [name]}, new RegExp(`production's ${name}`)]),
  ...PRODUCTION.queues.map(name => [`an account with the production queue ${name}`, {queues: [name]}, new RegExp(`production's ${name}`)]),
  ['a staging Worker given a sending key by hand', {workers: [WORKER], secrets: ['TWILIO_AUTH_TOKEN']}, /secret TWILIO_AUTH_TOKEN/],
  ['an account with no workers.dev name', {subdomain: null}, /no workers.dev name yet/],
]) test(`refused before anything is made: ${what}`, async () => {
  const {call, writes} = account(holds);
  await assert.rejects(prepare(call, quiet), why);
  assert.deepEqual(writes, []);
});

test("a refusal by Cloudflare is one sentence that never repeats Cloudflare's text or the account id", async () => {
  const {call} = account({refuse: '/queues'});
  await assert.rejects(prepare(call, quiet), error => /403 when asked to make a queue \(codes 10000\)/.test(error.message) && !error.message.includes(ACCOUNT) && !/private/.test(error.message));
  assert.throws(() => api('', 'x'), /missing/);
  assert.throws(() => api(ACCOUNT, ''), /missing/);
  assert.equal((await inspect(account().call)).subdomain, 'made-up-test');
});
