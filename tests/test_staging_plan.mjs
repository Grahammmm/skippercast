// Staging's plan and guard (docs/staging.md): the contract is that nothing of production's can be named, bound,
// written or handed to the staging Worker. Offline: the Cloudflare API is a small fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {ADVISOR_SECRETS, TRIP_QUEUES, deployConfig} from '../scripts/wrangler_config.mjs';
import {BUCKET, DATABASE, PRIVATE_BUCKET, PRODUCTION, PRODUCTION_SETTINGS, QUEUES, SWITCHES, WORKER, guard, guardEnvironment, guardSecrets, stagingConfig, stagingSecrets} from '../scripts/staging/plan.mjs';
import {APPROVED, approve, clock, computing, counter, entrance, fingerprint, truth, usage, api, inspect, prepare} from '../scripts/staging/account.mjs';
import {STAGING_SECRETS} from '../server/staging.ts';

const COMMIT = 'a'.repeat(40), ID = '12345678-1234-1234-1234-123456789abc', ACCOUNT = 'b'.repeat(32);
const text = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
const plan = () => stagingConfig(COMMIT, ID);
const refused = (change, why) => { const config = plan(); change(config); assert.throws(() => guard(config, ID), why); };

test('the staging plan holds exactly the expected names', () => {
  const config = plan();
  assert.deepEqual([config.name, config.d1_databases.map(d => d.database_name), config.r2_buckets.map(b => b.bucket_name), config.queues.producers.map(q => q.queue), config.queues.consumers.map(q => q.queue)],
    ['skippercast-staging', ['skippercast-staging-2'], ['skippercast-feeds-staging', 'skippercast-private-staging'], ['skippercast-trip-checks-staging'], ['skippercast-trip-checks-staging', 'skippercast-trip-checks-dlq-staging']]);
  assert.deepEqual(config.triggers.crons, ['*/15 * * * *']);
  assert.deepEqual([config.workers_dev, config.preview_urls, config.routes, config.account_id], [true, false, undefined, undefined]);
  assert.deepEqual(Object.keys(config.vars).sort(), ['BOAT_LOOKUP_ENABLED', 'BOAT_LOOKUP_GLOBAL_DAILY_LIMIT', 'COST_CEILING_R2_READS_PER_DAY', 'FLEET_ENABLED', 'IDENTITY_PROVIDER', 'PUBLIC_PAGES_ENABLED', 'STAGING_COMMIT', 'TERMS_STAND_IN', 'TRIP_LIMITS_FROM']);
});
test('refused: the first staging database, and a switch with another value', () => {
  refused(c => { c.d1_databases[0].database_name = 'skippercast-staging'; }, /names production's|the only database is skippercast-staging-2/);
  for (const name of Object.keys(SWITCHES)) for (const value of [undefined, 'other']) refused(c => { c.vars[name] = value; }, new RegExp(`the switch ${name} must be`));
  const workflow = readFileSync(new URL('../.github/workflows/deploy-staging.yml', import.meta.url), 'utf8');
  assert.deepEqual([...workflow.matchAll(/ d1 (?:migrations apply|execute) (\S+)/g)].map(m => m[1]), Array(3).fill(DATABASE));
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
  // Staging has a switch of its own under one of these names, with one value only.
  refused(c => { c.vars[name] = 'x'; }, new RegExp(name in SWITCHES ? `the switch ${name} must be` : `variable ${name} is not one staging may have`));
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
  refused(c => { c.r2_buckets.push({binding: 'NEW', bucket_name: 'new-staging'}); }, /only buckets/);
  refused(c => { c.r2_buckets.pop(); }, /only buckets/); refused(c => { c.r2_buckets[1].binding = 'FEEDS'; }, /only buckets/); refused(c => { c.r2_buckets.reverse(); }, /only buckets/);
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
    if (path === '/r2/metrics') return state.stored ? answer(state.stored) : answer(null, 403);
    if (path === '/queues') return answer(state.queues.map(queue_name => ({queue_name})));
    if (path === `/workers/scripts/${WORKER}/secrets`) return answer(state.secrets.map(name => ({name})));
    throw Error(`unexpected ${path}`);
  };
  return {call: api(ACCOUNT, 'made-up-token', fetcher), writes};
}
const quiet = () => {};

test('an empty test account gets one database, two buckets and two queues, and a second run makes nothing', async () => {
  const empty = account();
  assert.equal(await prepare(empty.call, quiet), ID);
  assert.deepEqual(empty.writes, [['/d1/database', DATABASE], ['/r2/buckets', BUCKET], ['/r2/buckets', PRIVATE_BUCKET], ...QUEUES.map(name => ['/queues', name])]);
  const full = account({workers: [WORKER, 'agency-staging'], databases: [DATABASE], buckets: [BUCKET, PRIVATE_BUCKET], queues: [...QUEUES], secrets: [...STAGING_SECRETS]});
  assert.equal(await prepare(full.call, quiet), ID);
  assert.deepEqual(full.writes, []);
  // Staging as it was before the second bucket.
  const older = account({databases: [DATABASE], buckets: [BUCKET], queues: [...QUEUES]}); await prepare(older.call, quiet); assert.deepEqual(older.writes, [['/r2/buckets', PRIVATE_BUCKET]]);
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

const size = (payloadSize, metadataSize = 0) => ({published: {payloadSize, metadataSize, objects: 1}, uploaded: {payloadSize: 0, metadataSize: 0, objects: 0}});
const month = (list = null) => { const asked = []; return Object.assign(async since => { asked.push(since); return list && list.map(([actionType, requests]) => ({dimensions: {actionType}, sum: {requests}})); }, {asked}); };

test('while no account is approved the first run only looks, tells what it found and stops', async () => {
  const {call, writes} = account({stored: {standard: size(0), infrequentAccess: size(0)}});
  await assert.rejects(approve(ACCOUNT, call, month(), ''), error => error.message.includes(`Fingerprint ${fingerprint(ACCOUNT)}. It holds Workers: 0, domains: this key may not look, databases: 0, buckets: 0, queues: 0. R2 this month: 0 bytes stored`)
    && /nothing was made/.test(error.message) && !error.message.includes(ACCOUNT));
  // What it can't read is said, and it stops all the same. Another account's things are named before that.
  await assert.rejects(approve(ACCOUNT, account().call, month(), ''), /Fingerprint .*403 when asked to read how much R2 stores/);
  await assert.rejects(approve(ACCOUNT, account({workers: ['shop']}).call, month(), ''), /it runs shop/);
  assert.deepEqual(writes, []);
});

test('only the approved account passes, and any other is refused before Cloudflare is asked anything', async () => {
  const never = async () => { throw Error('asked'); };
  await approve(ACCOUNT, never, never, fingerprint(ACCOUNT));
  await assert.rejects(approve('c'.repeat(32), never, never, fingerprint(ACCOUNT)), /isn't the approved test account/);
  assert.match(APPROVED, /^[0-9a-f]{64}$/); await assert.rejects(approve(ACCOUNT, never, never), /isn't the approved test account/); assert.equal(fingerprint(ACCOUNT).length, 64);
});

test('R2 is stopped at half of its free month, whichever of the three it is', async () => {
  const at = (stored, list) => usage(account({stored}).call, month(list), new Date('2026-12-23T06:00:00Z'));
  const small = {standard: size(1000, 24), infrequentAccess: size(0)};
  assert.match(await at(small), /^R2 this month: 1024 bytes stored of 10000000000 free\. This key may not count operations; the Worker itself stops at 100000 reads a day$/);
  assert.match(await at(small, [['GetObject', 7], ['PutObject', 2], ['ListObjects', 1], ['DeleteObject', 900_000]]), /3 writes and lists of 1000000 free, 7 reads of 10000000 free$/);
  await assert.rejects(at({standard: size(5e9), infrequentAccess: size(0)}), /at 50% of its free month \(bytes stored\)/);
  await assert.rejects(at(small, [['PutObject', 300_000], ['SomethingNew', 200_000]]), /at 50% .*\(writes and lists\)/);
  await assert.rejects(at(small, [['GetObject', 4e6], ['HeadObject', 1e6]]), /at 50% .*\(reads\)/);
  await assert.rejects(at({standard: size(0), infrequentAccess: size(1)}), /never free/);
  for (const stored of [{}, {standard: {}}]) await assert.rejects(at(stored), /doesn't say how much/);
  const count = month(); await usage(account({stored: small}).call, count, new Date('2026-12-23T06:00:00Z')); assert.deepEqual(count.asked, ['2026-12-01T00:00:00Z']);
});

test("the count of operations is null when this key may not see it, and never repeats Cloudflare's text", async () => {
  const from = (body, status = 200) => counter(ACCOUNT, 'made-up-token', async (url, {method, body: sent}) => { assert.equal(url, 'https://api.cloudflare.com/client/v4/graphql'); assert.equal(method, 'POST'); assert.equal(JSON.parse(sent).variables.account, ACCOUNT); return Response.json(body, {status}); })('2026-12-01T00:00:00Z');
  const rows = [{sum: {requests: 1}, dimensions: {actionType: 'GetObject'}}], answer = list => ({data: {viewer: {accounts: list}}});
  assert.deepEqual(await from(answer([{r2OperationsAdaptiveGroups: rows}])), rows);
  for (const [body, status] of [[answer([])], [answer([{r2OperationsAdaptiveGroups: []}])], [{data: null, errors: [{message: 'private'}]}], [answer([{r2OperationsAdaptiveGroups: rows}]), 403]]) assert.equal(await from(body, status), null);
});

test('the computing time is told in milliseconds, and a key that may not read it stops nothing', async () => {
  const day = Date.parse('2026-12-23T08:00:00Z'), told = (first, second) => computing(ACCOUNT, 'made-up-token', async (url, {body}) => {
    const {query, variables} = JSON.parse(body); assert.deepEqual(variables, {account: ACCOUNT, since: '2026-12-22T08:00:00.000Z', name: WORKER});
    const accounts = query.includes('workersInvocationsScheduled') ? second : first; return Response.json(accounts ? {data: {viewer: {accounts: [accounts]}}} : {data: null, errors: [{message: `private ${ACCOUNT}`}]});
  }, day);
  const calls = {workersInvocationsAdaptive: [{sum: {requests: 40}, quantiles: {cpuTimeP50: 2100, cpuTimeP99: 48_300}, dimensions: {status: 'success'}}, {sum: {requests: 2}, quantiles: {}, dimensions: {status: 'exceededResources'}}]};
  assert.equal(await told(calls, {workersInvocationsScheduled: [{status: 'success', cpuTimeUs: 9000}, {status: 'exceededCpu', cpuTimeUs: 41_000, datetime: '2026-12-28T19:00:12Z'}, {status: 'success', cpuTimeUs: 8000}]}),
    'Computing, all calls of the last day: success: 40, half under 2.1 ms, 99 of 100 under 48.3 ms; exceededResources: 2, half under unknown, 99 of 100 under unknown\nThe timer: 3 runs, 1 not successful (2026-12-28T19:00:12Z exceededCpu), middle 9.0 ms, longest 41.0 ms');
  assert.equal(await told({workersInvocationsAdaptive: []}, {workersInvocationsScheduled: []}), 'Computing, all calls of the last day: none counted yet\nThe timer: Cloudflare\'s statistics hold no run. They can miss them: last_claimed below says when it last ran');
  assert.equal(await told(null, null), 'Computing: this key may not read the calls\nThe timer: this key may not read its runs');
});

test('the minutes with a 99th percentile over 10 ms are told, worst first', async () => {
  const minute = (at, p99, requests = 3) => ({sum: {requests}, quantiles: {cpuTimeP50: 4000, cpuTimeP99: p99}, dimensions: {datetimeMinute: at}});
  const told = rows => computing(ACCOUNT, 'made-up-token', async (url, {body}) => Response.json({data: {viewer: {accounts: [JSON.parse(body).query.includes('datetimeMinute}') ? {workersInvocationsAdaptive: rows} : {workersInvocationsAdaptive: [], workersInvocationsScheduled: []}]}}}));
  const lines = (await told([minute('2026-12-23T07:46:00Z', 12_000), minute('2026-12-23T08:02:00Z', 110_900, 9), minute('2026-12-23T08:05:00Z', 10_000)])).split('\n');
  assert.equal(lines[1], 'Minutes whose 99th percentile is over 10 ms: 2 (a slower call in another minute doesn\'t show). The highest (UTC): 12-23 08:02 9 calls, half under 4.0 ms, 99 of 100 under 110.9 ms; 12-23 07:46 3 calls, half under 4.0 ms, 99 of 100 under 12.0 ms');
  assert.equal((await told([minute('2026-12-23T08:05:00Z', 9000)])).split('\n').length, 2);
  assert.equal((await told(Array.from({length: 30}, (_, i) => minute(`2026-12-23T09:${10 + i}:00Z`, 20_000)))).split('; ').length, 12);
});

test('the last truth checks are shown with every reason counted, and a day without a result says so', async () => {
  const asked = [], day = {day: '2026-12-28', finished_at: '2026-12-28T13:01:02.000Z', answered: 82, total: 84, green: 1, ages: '{"feed":40}', message: 'Tap',
    misses: JSON.stringify([{point: 'a', day: '2026-12-30', species: 'crab', reason: 'Could not check'}, {point: 'b', day: '2026-12-30', species: 'crab', reason: 'Could not check'}])};
  const read = results => truth((what, path, options) => { if (options?.method !== 'POST') return account({databases: [DATABASE]}).call(what, path, options); asked.push(options.body.sql); return [{results}]; });
  assert.deepEqual((await read([day, {day: '2026-12-27', finished_at: null, answered: null, total: null, green: null, misses: null, ages: null, message: 'No result'}])).split('\n'), [
    'The truth check of 2026-12-28: green, 82 of 84 answered, finished 2026-12-28T13:01:02.000Z, minutes old {"feed":40}', '  not answered, 2: crab: Could not check', '  its message: "Tap"',
    'The truth check of 2026-12-27: no result', '  its message: "No result"']);
  assert.match(await read([{...day, green: 0}]), /^The truth check of 2026-12-28: red, 82 of 84/);
  await assert.rejects(read([]), /no truth check is stored/);
  assert.ok(asked.every(sql => /^SELECT [^;]+$/.test(sql)));
});

test('the entrance report is shown as weather.gov has it, as staging stored it, and as the trip used it', async () => {
  const report = JSON.stringify({at: Date.parse('2026-12-23T16:05:15Z'), status: 'Restricted', restrictions: 'Recreational:26'}), older = JSON.stringify({at: Date.parse('2026-12-23T00:55:15Z'), status: 'Unmanned', restrictions: null}), asked = [];
  const row = {report, restriction: report, used: older, missing: 0, read_at: '2026-12-23T17:16:02.000Z', date: '2026-12-24', boat_length_ft: null, status: 'within limits', result: null, blocks: '["coast-guard"]', entrance: 'ENTRANCE: made-up line.', checked_at: '2026-12-23T08:15:00.000Z', counted: '2026-12-23T17:15:00.000Z, ended 2026-12-23T17:15:09.000Z'};
  const file = `<barXML><barstatus><name>Tillamook</name><time>1</time></barstatus><barstatus>\n<name>Morro Bay</name>\n<time>12/23/2026 08:05:15</time><status>Restricted</status><restrictions>Rec &amp; UPV:26</restrictions></barstatus><barstatus><name>Morro Bay</name><time>12/22/2026 16:55:15</time></barstatus></barXML>`;
  const read = (fetcher, results = [row]) => entrance((what, path, options) => { if (options?.method !== 'POST') return account({databases: [DATABASE]}).call(what, path, options); asked.push(options.body.sql); return [{results}]; }, fetcher, () => new Date('2026-12-23T17:20:00Z'));
  const good = async url => { assert.equal(url, 'https://www.weather.gov/source/pqr/barcams/AllBars.xml'); return new Response(file); };
  assert.deepEqual((await read(good)).replaceAll('\u202f', ' ').split('\n'), ['The entrance report, to compare by eye',
    'weather.gov, read 2026-12-23T17:20:00.000Z: time "12/23/2026 08:05:15", status "Restricted", restrictions "Rec &amp; UPV:26"',
    'weather.gov, read 2026-12-23T17:20:00.000Z: time "12/22/2026 16:55:15", status null, restrictions null',
    'Staging, read by the timer of 2026-12-23T17:16:02.000Z: time "12/23/26, 8:05:15 AM PST", status "Restricted", restrictions "Recreational:26"',
    'Staging, in force: time "12/23/26, 8:05:15 AM PST", status "Restricted", restrictions "Recreational:26"',
    'The latest recorded check, queued after its timer tried to read the file: 2026-12-23T17:15:00.000Z, ended 2026-12-23T17:15:09.000Z',
    'The trip\'s stored assessment of 2026-12-23T08:15:00.000Z used: time "12/22/26, 4:55:15 PM PST", status "Unmanned", restrictions null',
    'The trip on 2026-12-24, boat length not saved: within limits, may say nothing, blocked by ["coast-guard"]. ENTRANCE: made-up line.']);
  for (const sql of asked) assert.match(sql, /^SELECT [^;]*$/);
  for (const other of [async () => new Response('', {status: 503}), async () => { throw Error('down'); }]) assert.match(await read(other), /\nweather\.gov: could not be read at 2026-12-23T17:20:00\.000Z\n/);
  assert.match(await read(async () => new Response('<barXML></barXML>')), /\nweather\.gov, read 2026-12-23T17:20:00\.000Z: no entry of ours\n/);
  assert.match(await read(good, [{...row, report: null, restriction: null, used: null, read_at: null, counted: null}]), /timer of never: none\n.*in force: none\n.*read the file: none\n.* used: none\n/);
  await assert.rejects(read(good, []), /made-up Morro Bay trip is not there/);
});

test('the clock test is read with one question, a second one when a check is missing, in the test account only', async () => {
  const asked = [], row = {over: 5, checked: 2, first_missing: '2026-12-23 15:15:00', starts: '2026-12-23 15:00:00', last_claimed: null};
  const read = (holds, results) => clock((what, path, options) => { if (options?.method !== 'POST') return account(holds).call(what, path, options); asked.push([path, options.body]); return [{results: /FROM staging_checks/.test(options.body.sql) ? [{slot: '2026-12-23T15:00:00.000Z', at: '2026-12-23T15:00:20.000Z'}, {slot: '2026-12-23T15:15:00.000Z', at: '2026-12-23T15:31:00.000Z'}, {slot: '2026-12-23T15:45:00.000Z', at: '2026-12-23T15:45:20.000Z'}, {slot: '2026-12-23T16:00:00.000Z', at: '2026-12-23T15:59:59.000Z'}] : results}]; });
  assert.equal(await read({databases: [DATABASE]}, [row]), 'The clock test: over 5, checked 2, first_missing 2026-12-23 15:15:00, starts 2026-12-23 15:00:00, last_claimed none\nNot in time: 2026-12-23T15:15:00.000Z (ended 2026-12-23T15:31:00.000Z), 2026-12-23T15:30:00.000Z (no check), 2026-12-23T16:00:00.000Z (ended 2026-12-23T15:59:59.000Z)');
  assert.deepEqual(asked, [[`/accounts/{account}/d1/database/${ID}/query`, {sql: 'SELECT * FROM staging_clock'}], [`/accounts/{account}/d1/database/${ID}/query`, {sql: "SELECT slot,at FROM staging_checks WHERE owner='staging-clock' ORDER BY slot DESC LIMIT 400"}]]);
  await assert.rejects(read({databases: [DATABASE]}, []), /has no row/);
  await assert.rejects(read({databases: []}, [row]), /no staging database/);
  await assert.rejects(read({databases: [DATABASE], workers: ['skippercast']}, [row]), /isn't the test account/);
  assert.equal(asked.length, 3, 'refused before anything is asked');
});

test('refused: another ceiling on R2 reads', () => refused(c => { c.vars.COST_CEILING_R2_READS_PER_DAY = '300000'; }, /R2 reads stop at 100000 a day/));
