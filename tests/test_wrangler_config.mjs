import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {stripJsonComments, deployConfig, customDomains, features, advisorVars, fleetVars, FLEET_VARS, coastVars, COAST_VARS, tripVars, TRIP_VARS, chatVars, CHAT_VARS, ADVISOR_SECRETS, DEPLOY_PUBLIC_VARS, SECRET_NAME, deploySnapshot, deploySummary} from '../scripts/wrangler_config.mjs';

const PUBLIC_SWITCHES = ['COAST_FEEDS', 'ENABLE_QUEUES', 'ENABLE_ANALYTICS', 'ENABLE_ADVISOR',
  'TEXT_ADVISOR_ENABLED', 'ADVISOR_REPLIES_ENABLED', 'ADVISOR_SOCIAL_ENABLED', 'ADVISOR_INBOX_ENABLED',
  'FLEET_ENABLED', 'FLEET_MAP_ENABLED', 'CUSTOM_DOMAINS', 'WORKERS_INVOCATION_LOGS',
  'CHAT_ENABLED', 'CHAT_AI_ENABLED', 'CHAT_FEATURE_CATCH', 'CHAT_READER_ENABLED'];
const PRIVATE_VARS = Object.fromEntries([...ADVISOR_SECRETS, 'ADVISOR_NUMBER', 'ADVISOR_ADMIN_CONTACT_ID',
  'ADVISOR_MODEL', 'ADVISOR_FUTURE_ENABLED', 'FLEET_FUTURE_ENABLED', 'CLOUDFLARE_API_TOKEN', 'UNRELATED']
  .map(name => [name, 'private-value']));

test('public deploy receipt is an explicit allow-list, never all vars or a prefix', () => {
  assert.deepEqual(DEPLOY_PUBLIC_VARS, PUBLIC_SWITCHES);
  const snapshot = deploySnapshot('a'.repeat(40), {...PRIVATE_VARS,
    ...Object.fromEntries(PUBLIC_SWITCHES.map(name => [name, ` ${name}-value `]))});
  assert.deepEqual(Object.keys(snapshot), ['commit', 'variables']);
  assert.deepEqual(Object.keys(snapshot.variables), PUBLIC_SWITCHES);
  for (const name of PUBLIC_SWITCHES) assert.equal(snapshot.variables[name], `${name}-value`);
  assert.doesNotMatch(JSON.stringify(snapshot) + deploySummary(snapshot), /private-value/);
  for (const bad of ['', undefined, 'a'.repeat(39), 'a'.repeat(41), 'G'.repeat(40)])
    assert.throws(() => deploySnapshot(bad, PRIVATE_VARS), /full commit SHA/);
});

test('the public deploy receipt can never emit a name that looks like a secret', () => {
  assert.ok(DEPLOY_PUBLIC_VARS.includes('COAST_FEEDS'));
  for (const name of DEPLOY_PUBLIC_VARS) assert.doesNotMatch(name, /secret|token|key|password/i, name);
  assert.doesNotMatch(DEPLOY_PUBLIC_VARS.join(' '), SECRET_NAME);
  // Hostile environment: credential-looking names set to values, including the ones the workflow handles.
  const hostile = Object.fromEntries(['CLOUDFLARE_API_TOKEN', 'ANTHROPIC_API_KEY', 'ADVISOR_PHONE_KEY', 'META_APP_SECRET',
    'BLUEBUBBLES_PASSWORD', 'VAPID_PRIVATE_KEY', 'COAST_TOKEN', 'FLEET_API_KEY', 'ENABLE_SECRET_THING', 'SECRET_ADVISOR_WEBHOOK_TOKEN']
    .map(name => [name, 'leak-me']));
  const snapshot = deploySnapshot('e'.repeat(40), {...hostile, COAST_FEEDS: 'ocean'});
  for (const name of Object.keys(snapshot.variables)) assert.doesNotMatch(name, SECRET_NAME, name);
  assert.doesNotMatch(JSON.stringify(snapshot) + deploySummary({...snapshot, variables: {...snapshot.variables, ...hostile}}), /leak-me/);
  assert.equal(snapshot.variables.COAST_FEEDS, 'ocean');
});

test('receipt distinguishes unset from false; summary re-filters and escapes table values', () => {
  const snapshot = deploySnapshot('b'.repeat(40), {ENABLE_QUEUES: ' false ', ENABLE_ADVISOR: ' ',
    COAST_FEEDS: '<tag>|`&\nnext'});
  assert.equal(snapshot.variables.ENABLE_QUEUES, 'false');
  assert.equal(snapshot.variables.ENABLE_ADVISOR, '');
  assert.equal(snapshot.variables.WORKERS_INVOCATION_LOGS, '');
  const summary = deploySummary({...snapshot, variables: {...snapshot.variables, ...PRIVATE_VARS}});
  assert.match(summary, /\| ENABLE_QUEUES \| <code>false<\/code> \|/);
  assert.match(summary, /\| ENABLE_ADVISOR \| \(unset\) \|/);
  assert.match(summary, /&lt;tag&gt;&#124;`&amp;&#10;next/);
  assert.doesNotMatch(summary, /private-value|<tag>/);
});

test('snapshot CLI and successful-deploy summary use the same file and selected commit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-receipt-'));
  const script = fileURLToPath(new URL('../scripts/wrangler_config.mjs', import.meta.url));
  const out = join(dir, 'deploy.json'), summary = join(dir, 'summary.md'), commit = 'c'.repeat(40);
  try {
    const run = spawnSync(process.execPath, [script, '--snapshot', commit, out], {cwd: dir, encoding: 'utf8',
      env: {...process.env, ...PRIVATE_VARS, GITHUB_SHA: 'd'.repeat(40), GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', COAST_FEEDS: ' ocean,history ', ENABLE_QUEUES: 'false'}});
    assert.equal(run.status, 0, run.stderr);
    const snapshot = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(snapshot.commit, commit, 'selected SHA, not the newer workflow GITHUB_SHA');
    assert.equal(snapshot.rollout, '123-2');
    assert.equal(snapshot.variables.COAST_FEEDS, 'ocean,history');
    writeFileSync(summary, 'Existing outcome\n');
    const report = spawnSync(process.execPath, [script, '--summary', out], {cwd: dir, encoding: 'utf8',
      env: {...process.env, GITHUB_STEP_SUMMARY: summary, COAST_FEEDS: 'different-now'}});
    assert.equal(report.status, 0, report.stderr);
    assert.equal(readFileSync(summary, 'utf8'), 'Existing outcome\n' + deploySummary(snapshot));
    assert.doesNotMatch(readFileSync(out, 'utf8') + readFileSync(summary, 'utf8') + run.stdout + run.stderr, /private-value/);
    const workflow = readFileSync(new URL('../.github/workflows/deploy-cloudflare.yml', import.meta.url), 'utf8');
    assert.match(workflow, /node "\$CONTROLLER\/scripts\/wrangler_config.mjs" --snapshot "\$DEPLOY_SHA" dist\/client\/deploy.json/);
    assert.match(workflow, /Summarize the deployed production switches\n        if: steps.smoke.outputs.deployed == 'true'\n        run: node "\$CONTROLLER\/scripts\/wrangler_config.mjs" --summary dist\/client\/deploy.json/);
    // The same receipt is kept per run, only after a smoke-tested deploy, named for the selected commit.
    assert.match(workflow, /Keep the deployed switches snapshot as a run artifact\n        if: steps.smoke.outputs.deployed == 'true'\n(?:        #[^\n]*\n)?        continue-on-error: true\n        uses: actions\/upload-artifact@[0-9a-f]{40}[^\n]*\n        with:\n(?:          #[^\n]*\n)?          name: deploy-json-\$\{\{ needs.source.outputs.sha \}\}\n          path: dist\/client\/deploy.json\n          if-no-files-found: error\n/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('comment stripping leaves // and /* inside strings alone', () => {
  const text = '{\n  // a comment\n  "url": "https://example.com/a//b", /* block */ "glob": "x/*y*/z",\n  "n": 1, // trailing\n}';
  assert.deepEqual(JSON.parse(stripJsonComments(text)), {url: 'https://example.com/a//b', glob: 'x/*y*/z', n: 1});
  assert.deepEqual(JSON.parse(stripJsonComments('{"q": "say \\"//hi\\""}')), {q: 'say "//hi"'});
});

test('the committed wrangler.jsonc becomes a valid deploy config', () => {
  const text = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const config = deployConfig(text, '12345678-1234-1234-1234-123456789abc', 'skippercast-feeds');
  assert.equal(config.d1_databases[0].database_id, '12345678-1234-1234-1234-123456789abc');
  assert.equal(config.r2_buckets[0].bucket_name, 'skippercast-feeds');
  assert.equal(config.main, 'dist/server/chat.mjs');
  assert.deepEqual(config.assets.run_worker_first, ['/rebuild-a/*']);
  assert.equal(config.assets.directory, 'dist/client');
  assert.equal(config.assets.binding, 'ASSETS');
  assert.throws(() => deployConfig(text, 'not-an-id', 'skippercast-feeds'));
  assert.throws(() => deployConfig(text, '12345678-1234-1234-1234-123456789abc', 'Bad_Bucket'));
});

test('without CUSTOM_DOMAINS the deploy config is workers.dev only', () => {
  const text = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  for (const domains of [undefined, '', ' , ']) {
    const config = deployConfig(text, '12345678-1234-1234-1234-123456789abc', 'skippercast-feeds', domains);
    assert.equal(config.routes, undefined);
    assert.equal(config.workers_dev, true);
  }
});

test('CUSTOM_DOMAINS becomes custom-domain routes and keeps workers.dev on', () => {
  const text = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const config = deployConfig(text, '12345678-1234-1234-1234-123456789abc', 'skippercast-feeds', 'skippercast.com, www.skippercast.com,skippercast.com');
  assert.deepEqual(config.routes, [
    {pattern: 'skippercast.com', custom_domain: true},
    {pattern: 'www.skippercast.com', custom_domain: true},
  ]);
  assert.equal(config.workers_dev, true, 'the workers.dev staging URL keeps working');
  assert.deepEqual(customDomains('SkipperCast.com'), ['skippercast.com']);
  for (const bad of ['https://skippercast.com', 'skippercast.com/*', '*.skippercast.com', 'skippercast.com:443', 'localhost', 'a b.com'])
    assert.throws(() => deployConfig(text, '12345678-1234-1234-1234-123456789abc', 'skippercast-feeds', bad), /custom domain/, bad);
});

test('the CLI passes the fourth argument through as custom domains', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrangler-config-')), out = join(dir, 'w.json');
  try {
    const run = spawnSync(process.execPath, ['scripts/wrangler_config.mjs', '12345678-1234-1234-1234-123456789abc', 'skippercast-feeds', out, 'skippercast.com,www.skippercast.com'], {cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8'});
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')).routes.map(r => r.pattern), ['skippercast.com', 'www.skippercast.com']);
    const plain = spawnSync(process.execPath, ['scripts/wrangler_config.mjs', '12345678-1234-1234-1234-123456789abc', 'skippercast-feeds', out, ''], {cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8'});
    assert.equal(plain.status, 0, plain.stderr);assert.equal(JSON.parse(readFileSync(out, 'utf8')).routes, undefined);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('hardening: WORKERS_INVOCATION_LOGS="false" turns off only the invocation log (its message is the URL, with any path token); our own logs stay', () => {
  const text = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'), id = '12345678-1234-1234-1234-123456789abc';
  for (const value of [undefined, '', 'true', '0', 'no']) assert.equal(features({WORKERS_INVOCATION_LOGS: value}).invocationLogs, true, String(value));
  for (const value of ['false', ' FALSE ']) assert.equal(features({WORKERS_INVOCATION_LOGS: value}).invocationLogs, false, value);
  const committed = JSON.parse(stripJsonComments(text)).observability;
  assert.deepEqual(deployConfig(text, id, 'skippercast-feeds').observability, committed, 'unchanged by default');
  assert.deepEqual(deployConfig(text, id, 'skippercast-feeds', '', {invocationLogs: false}).observability, {...committed, logs: {invocation_logs: false}});
  assert.equal(deployConfig(text, id, 'skippercast-feeds', '', {invocationLogs: false}).observability.enabled, true, 'Workers Logs stays on');
  const workflow = readFileSync(new URL('../.github/workflows/deploy-cloudflare.yml', import.meta.url), 'utf8');
  assert.match(workflow, /^ {10}WORKERS_INVOCATION_LOGS: \$\{\{ vars\.WORKERS_INVOCATION_LOGS \}\}$/m);
});

test('queues are added only when ENABLE_QUEUES is "true" (any case), and their binding is typed in Env', () => {
  const text = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'), id = '12345678-1234-1234-1234-123456789abc';
  for (const value of [undefined, '', 'false', '1', 'yes', 'TRUE ']) assert.equal(features({ENABLE_QUEUES: value}).queues, value === 'TRUE ', String(value));
  assert.equal(deployConfig(text, id, 'skippercast-feeds').queues, undefined, 'off by default');
  assert.equal(JSON.parse(stripJsonComments(text)).queues, undefined, 'the committed config never binds queues itself');
  const config = deployConfig(text, id, 'skippercast-feeds', '', {queues: true});
  assert.deepEqual(config.queues.producers, [{queue: 'skippercast-trip-checks', binding: 'TRIP_QUEUE'}]);
  const [main, dlq] = config.queues.consumers;
  assert.equal(main.queue, 'skippercast-trip-checks');
  assert.equal(main.dead_letter_queue, 'skippercast-trip-checks-dlq');
  assert.equal(main.max_batch_size, 1);
  assert.equal(main.max_retries, 3);
  assert.equal(dlq.queue, 'skippercast-trip-checks-dlq');
  const env = readFileSync(new URL('../server/env.ts', import.meta.url), 'utf8');
  for (const {binding} of config.queues.producers) assert.match(env, new RegExp(`^\\s+${binding}\\?:`, 'm'), `server/env.ts declares ${binding}`);
});

test('the CLI reads ENABLE_QUEUES from the environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrangler-config-')), out = join(dir, 'w.json'), cwd = fileURLToPath(new URL('..', import.meta.url));
  try {
    const on = spawnSync(process.execPath, ['scripts/wrangler_config.mjs', '12345678-1234-1234-1234-123456789abc', 'skippercast-feeds', out, ''], {cwd, encoding: 'utf8', env: {...process.env, ENABLE_QUEUES: 'true'}});
    assert.equal(on.status, 0, on.stderr);
    assert.match(on.stdout, /with queues/);
    assert.equal(JSON.parse(readFileSync(out, 'utf8')).queues.producers[0].binding, 'TRIP_QUEUE');
    const off = spawnSync(process.execPath, ['scripts/wrangler_config.mjs', '12345678-1234-1234-1234-123456789abc', 'skippercast-feeds', out, ''], {cwd, encoding: 'utf8', env: {...process.env, ENABLE_QUEUES: ''}});
    assert.equal(off.status, 0, off.stderr);
    assert.equal(JSON.parse(readFileSync(out, 'utf8')).queues, undefined);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('the deploy script creates the queues only when enabled, before the config that binds them', () => {
  const script = readFileSync(new URL('../scripts/cloudflare_deploy.sh', import.meta.url), 'utf8');
  const create = script.indexOf('queues create'), generate = script.indexOf('node scripts/wrangler_config.mjs');
  assert.ok(create > 0 && create < generate, 'queues exist before the Worker is deployed with their bindings');
  assert.match(script, /if \[ "\$\{ENABLE_QUEUES:-\}" = "true" \]/);
  assert.match(script, /queues info "\$queue"/, 'an existing queue is left alone');
  assert.ok(script.indexOf('skippercast-trip-checks-dlq') < script.indexOf('skippercast-trip-checks;'), 'the dead-letter queue is created first');
  const workflow = readFileSync(new URL('../.github/workflows/deploy-cloudflare.yml', import.meta.url), 'utf8');
  assert.match(workflow, /ENABLE_QUEUES: \$\{\{ vars\.ENABLE_QUEUES \}\}/);
});

test('the deploy script takes the VAPID pair from the backup bucket, generating it once, and refuses a malformed pair', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-'));
  try {
    const log = join(dir, 'wrangler.log');
    const wrangler = fileURLToPath(new URL('./fixtures/fake-wrangler.sh', import.meta.url));
    const script = fileURLToPath(new URL('../scripts/cloudflare_deploy.sh', import.meta.url));
    const run = keys => spawnSync('bash', [script], {cwd: dir, encoding: 'utf8',
      env: {PATH: process.env.PATH, HOME: dir, WRANGLER: wrangler, CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'a', PRODUCTION_VERSION: '12345678-0000-4000-8000-000000000001', FAKE_LOG: log, FAKE_STORE: join(dir, 'stored.json'), ...keys}});
    const first = run({});
    assert.match(first.stdout, /generated and saved to r2:\/\/skippercast-backups\/secrets\/vapid\.json/, first.stderr);
    assert.ok(readFileSync(log, 'utf8').includes('d1 list'), 'the key step completed and the deploy went on: ' + first.stderr);
    const stored = JSON.parse(readFileSync(join(dir, 'stored.json'), 'utf8'));
    assert.equal(stored.VAPID_PUBLIC_KEY.length, 87); assert.equal(stored.VAPID_PRIVATE_KEY.length, 43);
    assert.throws(() => readFileSync(join(dir, 'var', 'vapid.json')), /ENOENT/, 'the pair never stays on disk');
    const second = run({});
    assert.match(second.stdout, /read from r2:/);
    assert.equal(JSON.parse(readFileSync(join(dir, 'stored.json'), 'utf8')).VAPID_PUBLIC_KEY, stored.VAPID_PUBLIC_KEY, 'the same pair is reused');
    assert.equal((readFileSync(log, 'utf8').match(/r2 object put/g) || []).length, 1, 'generated exactly once');
    // A read that fails for any reason other than a missing object must never generate a new pair over the stored one.
    const outage = run({FAKE_R2_FAIL: 'Authentication error [code: 10000]'});
    assert.equal(outage.status, 1, outage.stdout + outage.stderr);
    assert.match(outage.stdout, /refusing to generate a new pair/);
    assert.equal((readFileSync(log, 'utf8').match(/r2 object put/g) || []).length, 1, 'no second put after a failed read');
    assert.equal(JSON.parse(readFileSync(join(dir, 'stored.json'), 'utf8')).VAPID_PUBLIC_KEY, stored.VAPID_PUBLIC_KEY, 'the stored pair is untouched');
    assert.doesNotMatch(first.stdout + second.stdout, new RegExp(stored.VAPID_PRIVATE_KEY.slice(0, 12)), 'the private key is never printed');
    const actions = run({GITHUB_ACTIONS: 'true'});
    assert.equal((actions.stdout.match(/::add-mask::/g) || []).length, 2, 'under Actions the pair is masked: ' + actions.stdout);
    const short = run({VAPID_PUBLIC_KEY: 'B'.repeat(86), VAPID_PRIVATE_KEY: 'k'.repeat(43)});
    assert.equal(short.status, 1);
    assert.match(short.stderr, /wrong length/);
    assert.doesNotMatch(readFileSync(log, 'utf8'), /d1 export|migrations apply|versions upload|deploy --config/, 'nothing deployed on a bad pair');
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

const ID = '12345678-1234-1234-1234-123456789abc';
const committed = () => readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
const ADVISOR_ENV = {TEXT_ADVISOR_ENABLED: 'true', ADVISOR_CHANNEL: 'twilio', ADVISOR_MODEL: ' claude-opus-5-5 ', ADVISOR_NUMBER: '',
  ADVISOR_BETA_REGIONS: ' morro-bay ', ADVISOR_BETA_LANGS: ' en ',
  BLUEBUBBLES_PRIVATE_API: 'true', ENABLE_ADVISOR: 'true', PATH: '/usr/bin', OTHER_ADVISOR: 'x'};

test('advisor off: the deploy config is byte-identical to the config without the feature, whatever the environment holds', () => {
  const text = committed();
  // What deployConfig produced before ENABLE_ADVISOR existed: the committed file with the id, bucket and workers.dev filled in.
  const before = JSON.parse(stripJsonComments(text));
  before.d1_databases[0].database_id = ID; before.r2_buckets[0].bucket_name = 'skippercast-feeds'; before.workers_dev = true;
  const serialize = config => JSON.stringify(config, null, 2) + '\n';
  assert.equal(serialize(deployConfig(text, ID, 'skippercast-feeds')), serialize(before));
  assert.equal(serialize(deployConfig(text, ID, 'skippercast-feeds', '', {advisor: false, environ: ADVISOR_ENV})), serialize(before));
  assert.equal(serialize(deployConfig(text, ID, 'skippercast-feeds', '', {queues: true, environ: ADVISOR_ENV})),
    serialize(deployConfig(text, ID, 'skippercast-feeds', '', {queues: true})));
  for (const value of [undefined, '', 'false', '1', 'TRUE ']) assert.equal(features({ENABLE_ADVISOR: value}).advisor, value === 'TRUE ', String(value));
});

test('advisor on: the private media bucket, the advisor queue pair and the advisor vars are added', () => {
  const config = deployConfig(committed(), ID, 'skippercast-feeds', '', {advisor: true, environ: ADVISOR_ENV});
  assert.deepEqual(config.r2_buckets, [{binding: 'FEEDS', bucket_name: 'skippercast-feeds'}, {binding: 'ADVISOR_MEDIA', bucket_name: 'skippercast-advisor-media'}]);
  assert.deepEqual(config.queues.producers, [{queue: 'skippercast-advisor', binding: 'ADVISOR_QUEUE'}]);
  assert.deepEqual(config.queues.consumers, [
    {queue: 'skippercast-advisor', max_batch_size: 10, max_batch_timeout: 5, max_retries: 3, max_concurrency: 2, retry_delay: 20, dead_letter_queue: 'skippercast-advisor-dlq'},
    {queue: 'skippercast-advisor-dlq', max_batch_size: 25, max_batch_timeout: 30, max_retries: 0, max_concurrency: 1},
  ]);
  // Existing vars stay; advisor vars are trimmed, empty ones left out, unrelated keys ignored.
  assert.deepEqual(config.vars, {IDENTITY_PROVIDER: 'skippercast', BOAT_LOOKUP_ENABLED: 'true', BOAT_LOOKUP_GLOBAL_DAILY_LIMIT: '500', COST_CEILING_R2_READS_PER_DAY: '300000',
    ADVISOR_CHANNEL: 'twilio', ADVISOR_MODEL: 'claude-opus-5-5', ADVISOR_BETA_REGIONS: 'morro-bay', ADVISOR_BETA_LANGS: 'en', BLUEBUBBLES_PRIVATE_API: 'true', TEXT_ADVISOR_ENABLED: 'true'});
  // Without advisor vars in the environment only the bindings change.
  assert.deepEqual(deployConfig(committed(), ID, 'skippercast-feeds', '', {advisor: true}).vars, JSON.parse(stripJsonComments(committed())).vars);
  const env = readFileSync(new URL('../server/env.ts', import.meta.url), 'utf8');
  for (const binding of ['ADVISOR_MEDIA', 'ADVISOR_QUEUE', ...Object.keys(config.vars)]) assert.match(env, new RegExp(`^\\s+${binding}\\?:`, 'm'), `server/env.ts declares ${binding}`);
});

test('trip and advisor queues together: producers and consumers are concatenated, trip first', () => {
  const config = deployConfig(committed(), ID, 'skippercast-feeds', '', {queues: true, advisor: true});
  assert.deepEqual(config.queues.producers.map(p => p.binding), ['TRIP_QUEUE', 'ADVISOR_QUEUE']);
  assert.deepEqual(config.queues.consumers.map(c => c.queue), ['skippercast-trip-checks', 'skippercast-trip-checks-dlq', 'skippercast-advisor', 'skippercast-advisor-dlq']);
  // The exported constants are never mutated by a build.
  assert.equal(deployConfig(committed(), ID, 'skippercast-feeds', '', {queues: true}).queues.producers.length, 1);
});

test('a secret named as a deploy variable is refused, never copied into vars', () => {
  for (const key of ['ADVISOR_WEBHOOK_TOKEN', 'ADVISOR_PHONE_KEY', 'ADVISOR_WEB_INVITE'])
    assert.throws(() => deployConfig(committed(), ID, 'skippercast-feeds', '', {advisor: true, environ: {[key]: 'secret-value'}}), new RegExp(key));
  // Non-advisor secret names are not vars candidates at all, so they are simply ignored.
  assert.deepEqual(advisorVars({ANTHROPIC_API_KEY: 'k', TWILIO_AUTH_TOKEN: 't', META_IG_TOKEN: 'm'}), {});
  assert.ok(ADVISOR_SECRETS.has('ADVISOR_WEBHOOK_TOKEN') && ADVISOR_SECRETS.has('ADVISOR_PHONE_KEY'));
  // Even an empty secret-named variable is refused: its presence is the mistake.
  assert.throws(() => advisorVars({ADVISOR_PHONE_KEY: ''}), /ADVISOR_PHONE_KEY/);
});

test('the CLI reads ENABLE_ADVISOR and the advisor vars from the environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrangler-config-')), out = join(dir, 'w.json'), cwd = fileURLToPath(new URL('..', import.meta.url));
  try {
    const on = spawnSync(process.execPath, ['scripts/wrangler_config.mjs', ID, 'skippercast-feeds', out, ''], {cwd, encoding: 'utf8',
      env: {...process.env, ENABLE_ADVISOR: 'true', ENABLE_QUEUES: '', TEXT_ADVISOR_ENABLED: 'true', ADVISOR_CHANNEL: 'twilio', ADVISOR_BETA_REGIONS: ' morro-bay ', ADVISOR_BETA_LANGS: ' en '}});
    assert.equal(on.status, 0, on.stderr);
    assert.match(on.stdout, /with advisor/);
    const config = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(config.vars.TEXT_ADVISOR_ENABLED, 'true'); assert.equal(config.vars.ADVISOR_CHANNEL, 'twilio');
    assert.equal(config.vars.ADVISOR_BETA_REGIONS, 'morro-bay'); assert.equal(config.vars.ADVISOR_BETA_LANGS, 'en');
    assert.equal(config.queues.producers[0].binding, 'ADVISOR_QUEUE');
    const off = spawnSync(process.execPath, ['scripts/wrangler_config.mjs', ID, 'skippercast-feeds', out, ''], {cwd, encoding: 'utf8',
      env: {...process.env, ENABLE_ADVISOR: '', ENABLE_QUEUES: '', TEXT_ADVISOR_ENABLED: 'true'}});
    assert.equal(off.status, 0, off.stderr);
    assert.equal(JSON.parse(readFileSync(out, 'utf8')).vars.TEXT_ADVISOR_ENABLED, undefined, 'vars are copied only with ENABLE_ADVISOR');
    const secret = spawnSync(process.execPath, ['scripts/wrangler_config.mjs', ID, 'skippercast-feeds', out, ''], {cwd, encoding: 'utf8',
      env: {...process.env, ENABLE_ADVISOR: 'true', ADVISOR_WEBHOOK_TOKEN: 'leak-me'}});
    assert.notEqual(secret.status, 0);
    assert.match(secret.stderr, /ADVISOR_WEBHOOK_TOKEN is a secret/);
    assert.doesNotMatch(secret.stderr + secret.stdout, /leak-me/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('the deploy script creates the advisor bucket and queues only with ENABLE_ADVISOR, before the config that binds them', () => {
  const script = readFileSync(new URL('../scripts/cloudflare_deploy.sh', import.meta.url), 'utf8');
  const block = script.indexOf('if [ "${ENABLE_ADVISOR:-}" = "true" ]'), generate = script.indexOf('node scripts/wrangler_config.mjs');
  assert.ok(block > 0 && block < generate, 'the advisor block runs before the deploy config is written');
  const body = script.slice(block, script.indexOf('\nfi\n', block));
  assert.match(body, /r2 bucket create skippercast-advisor-media/);
  assert.match(body, /grep -qi "already exist"/, 'an existing bucket is success');
  assert.match(body, /for queue in skippercast-advisor-dlq skippercast-advisor; do/, 'the dead-letter queue is created first');
  assert.match(body, /queues info "\$queue"/);
  const workflow = readFileSync(new URL('../.github/workflows/deploy-cloudflare.yml', import.meta.url), 'utf8');
  for (const name of ['ENABLE_ADVISOR', 'TEXT_ADVISOR_ENABLED', 'ADVISOR_CHANNEL', 'ADVISOR_REPLIES_ENABLED', 'ADVISOR_SOCIAL_ENABLED', 'ADVISOR_INBOX_ENABLED',
    'ADVISOR_NUMBER', 'ADVISOR_PUBLIC_BASE', 'ADVISOR_REGION_DEFAULT', 'ADVISOR_BETA_REGIONS', 'ADVISOR_BETA_LANGS', 'ADVISOR_MODEL', 'ADVISOR_VISION_MODEL', 'ADVISOR_VISION_PROVIDERS',
    'ADVISOR_DAILY_MESSAGES_PER_CONTACT', 'ADVISOR_DAILY_LLM_PER_CONTACT', 'ADVISOR_GLOBAL_DAILY_LLM', 'ADVISOR_GLOBAL_DAILY_VISION', 'ADVISOR_DAILY_LLM_PER_IP', 'ADVISOR_GLOBAL_DAILY_LLM_WEB', 'ADVISOR_GLOBAL_DAILY_COLD', 'ADVISOR_COLD_INVITES', 'ADVISOR_TEXTING_OPEN',
    'ADVISOR_AUTO_PUBLISH_AFTER', 'ADVISOR_ADMIN_CONTACT_ID', 'ADVISOR_INBOX_PUBLIC_REPLIES', 'BLUEBUBBLES_PRIVATE_API',
    'ADVISOR_BEST_BETS', 'ADVISOR_HOWD_IT_GO'])
    assert.match(workflow, new RegExp(`^ {10}${name}: \\$\\{\\{ vars\\.${name} \\}\\}$`, 'm'), name);
  for (const secret of ADVISOR_SECRETS) assert.doesNotMatch(workflow, new RegExp(`\\b${secret}: \\$\\{\\{ vars\\.`), `${secret} is never a variable`);
});

// CF-01: the charter fleet's switches have no bindings, so its allowlisted vars are copied whenever set.
test("Chat's settings reach the Worker only from the deploy, and its keys never do", () => {
  const base = deployConfig(committed(), ID, 'skippercast-feeds');
  assert.ok(!Object.keys(base.vars).some(name => name.startsWith('CHAT_')), 'off unless a repository variable says so');
  assert.ok(!('durable_objects' in base), 'while Chat is off, a missing storage Worker cannot stop the site');
  assert.deepEqual(deployConfig(committed(), ID, 'skippercast-feeds', '', {environ: {CHAT_ENABLED: ' ', CHAT_AI_ENABLED: ''}}), base);
  const on = deployConfig(committed(), ID, 'skippercast-feeds', '', {environ: {CHAT_ENABLED: ' 1 ', CHAT_AI_FUNDING: '2027-01:100'}});
  assert.deepEqual(on.vars, {...base.vars, CHAT_ENABLED: '1', CHAT_AI_FUNDING: '2027-01:100'});
  // No AI binding for anybody but the danger reader, and only while its own switch is on.
  for (const environ of [{CHAT_ENABLED: '1', CHAT_AI_ENABLED: '1'}, {CHAT_READER_ENABLED: 'true'}, {CHAT_READER_ENABLED: '0'}])
    assert.ok(!('ai' in deployConfig(committed(), ID, 'skippercast-feeds', '', {environ})));
  assert.deepEqual(deployConfig(committed(), ID, 'skippercast-feeds', '', {environ: {CHAT_READER_ENABLED: '1'}}).ai, {binding: 'AI'});
  // The site owns no storage class. It points at the ones Chat's own Worker has released.
  const store = JSON.parse(readFileSync(new URL('../release/chat/store.json', import.meta.url), 'utf8'));
  const {bindings} = on.durable_objects;
  assert.ok(!('migrations' in on));
  assert.deepEqual(bindings.map(b => b.class_name), store.migrations.flatMap(m => m.new_sqlite_classes));
  assert.ok(bindings.every(b => b.script_name === store.name));
  // Reviewers can still take a photo down after Chat itself is switched off again.
  assert.deepEqual(deployConfig(committed(), ID, 'skippercast-feeds', '', {environ: {CHAT_DEVICE_TOOLS: '1'}}).durable_objects, on.durable_objects);
  // Every setting Chat's code reads is a listed variable, a binding or a secret.
  const worker = new URL('../release/chat/worker/', import.meta.url);
  const read = new Set(readdirSync(worker).flatMap(name => [...readFileSync(new URL(name, worker), 'utf8').matchAll(/env\.(CHAT_[A-Z_]+)/g)].map(m => m[1])));
  const secrets = ['CHAT_OPENAI_KEY', 'CHAT_OWNER_KEY', 'CHAT_REVIEW_OWNER', 'CHAT_REVIEW_PARTNER', 'CHAT_SIGNING_KEY', 'CHAT_TURNSTILE_SECRET'];
  // CHAT_CREDITS is an optional link to a spending ledger that this site does not have.
  assert.deepEqual([...read].sort(), [...CHAT_VARS, ...secrets, ...bindings.map(b => b.name), 'CHAT_CREDITS'].sort());
  assert.deepEqual(chatVars(Object.fromEntries(secrets.map(name => [name, 'leak-me']))), {});
  const workflow = readFileSync(new URL('../.github/workflows/deploy-cloudflare.yml', import.meta.url), 'utf8');
  for (const name of CHAT_VARS) assert.match(workflow, new RegExp(`^ {10}${name}: \\$\\{\\{ vars\\.${name} \\}\\}$`, 'm'), name);
  for (const name of secrets) assert.doesNotMatch(workflow, new RegExp(name), name);
});

test('fleet vars: FLEET_ENABLED, FLEET_MAP_ENABLED and FLEET_PUBLIC_HEAT_ENABLED only are copied (trimmed, non-empty) with or without ENABLE_ADVISOR; without them the config is unchanged', () => {
  const base = deployConfig(committed(), ID, 'skippercast-feeds');
  assert.deepEqual(deployConfig(committed(), ID, 'skippercast-feeds', '', {environ: {PATH: '/usr/bin', FLEET_ENABLED: '', FLEET_MAP_ENABLED: '  '}}), base);
  const on = deployConfig(committed(), ID, 'skippercast-feeds', '', {environ: {FLEET_ENABLED: ' true ', FLEET_MAP_ENABLED: 'false', OTHER_FLEET: 'x'}});
  assert.deepEqual(on.vars, {...base.vars, FLEET_ENABLED: 'true', FLEET_MAP_ENABLED: 'false'});
  assert.deepEqual({...on, vars: base.vars}, base, 'only vars change: no bindings');
  const both = deployConfig(committed(), ID, 'skippercast-feeds', '', {advisor: true, environ: {...ADVISOR_ENV, FLEET_ENABLED: 'true'}});
  assert.equal(both.vars.FLEET_ENABLED, 'true'); assert.equal(both.vars.TEXT_ADVISOR_ENABLED, 'true');
  assert.deepEqual(fleetVars({FLEET_ENABLED: 'true', ADVISOR_MODEL: 'm', GOOGLE_PLACES_API_KEY: 'k', AISSTREAM_API_KEY: 'k'}), {FLEET_ENABLED: 'true'});
  assert.deepEqual(FLEET_VARS, ['FLEET_ENABLED', 'FLEET_MAP_ENABLED', 'FLEET_PUBLIC_HEAT_ENABLED']);
  assert.deepEqual(fleetVars({FLEET_PUBLIC_HEAT_ENABLED: ' false '}), {FLEET_PUBLIC_HEAT_ENABLED: 'false'});
  // An allowlist, not a prefix: a FLEET_*-named secret is never published as a plain var.
  assert.deepEqual(fleetVars({FLEET_AIS_TOKEN: 'secret', FLEET_OTHER: 'x', FLEET_MAP_ENABLED: 'true'}), {FLEET_MAP_ENABLED: 'true'});
  assert.equal(JSON.stringify(deployConfig(committed(), ID, 'skippercast-feeds', '', {environ: {FLEET_AIS_TOKEN: 'secret'}})), JSON.stringify(base));
  const env = readFileSync(new URL('../server/env.ts', import.meta.url), 'utf8');
  for (const name of FLEET_VARS) assert.match(env, new RegExp(`^\\s+${name}\\?:`, 'm'), `server/env.ts declares ${name}`);
  const workflow = readFileSync(new URL('../.github/workflows/deploy-cloudflare.yml', import.meta.url), 'utf8');
  for (const name of ['FLEET_ENABLED', 'FLEET_MAP_ENABLED']) assert.match(workflow, new RegExp(`^ {10}${name}: \\$\\{\\{ vars\\.${name} \\}\\}$`, 'm'), name);
});

test('public pages: the deploy passes only the exact switch when non-empty, independently of ENABLE_ADVISOR', () => {
  for (const ENABLE_ADVISOR of ['', 'true']) {
    const build = vars => {
      const environ = {ENABLE_ADVISOR, ...vars};
      return deployConfig(committed(), ID, 'skippercast-feeds', '', {...features(environ), environ});
    };
    const base = build({});
    const unrelated = {PUBLIC_PAGES_ENABLED_EXTRA: 'true', PUBLIC_PAGES_OTHER: 'true'};
    assert.equal(Object.hasOwn(base.vars ?? {}, 'PUBLIC_PAGES_ENABLED'), false);
    for (const value of ['', '  ']) assert.deepEqual(build({...unrelated, PUBLIC_PAGES_ENABLED: value}), base);
    for (const value of ['true', 'false']) {
      assert.deepEqual(build({...unrelated, PUBLIC_PAGES_ENABLED: value}), {
        ...base, vars: {...base.vars, PUBLIC_PAGES_ENABLED: value},
      });
    }
  }
  const workflow = readFileSync(new URL('../.github/workflows/deploy-cloudflare.yml', import.meta.url), 'utf8');
  const deployEnv = workflow.split('        id: deploy\n')[1]?.split('        run:')[0] ?? '';
  assert.match(deployEnv, /^ {10}PUBLIC_PAGES_ENABLED: \$\{\{ vars\.PUBLIC_PAGES_ENABLED \}\}$/m);
});

// FE-61 removed the v1 shell and its UI_V2 switch: the Worker reads nothing, so the deploy config must not carry it.
test('UI_V2 is gone: not copied into the deploy config, not declared by the Worker, not passed by the deploy workflow', () => {
  const base = deployConfig(committed(), ID, 'skippercast-feeds');
  const withIt = deployConfig(committed(), ID, 'skippercast-feeds', '', {environ: {UI_V2: 'true', FLEET_ENABLED: 'true'}});
  assert.deepEqual(withIt.vars, {...base.vars, FLEET_ENABLED: 'true'}, 'UI_V2 in the environment is ignored');
  assert.equal(Object.hasOwn(withIt.vars, 'UI_V2'), false);
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
  assert.doesNotMatch(read('../server/env.ts'), /UI_V2/, 'server/env.ts does not declare UI_V2');
  assert.doesNotMatch(read('../.github/workflows/deploy-cloudflare.yml'), /UI_V2/, 'deploy-cloudflare.yml does not pass UI_V2');
  assert.equal(Object.hasOwn(JSON.parse(read('../deployments/production.json')), 'ui_v2'), false, 'deployments/production.json has no ui_v2');
});

// FE-84: the coast snapshot switch is a plain var too; unset keeps every source on the Fish Worker bridge.
test('coast vars: COAST_FEEDS only is copied (trimmed, non-empty); the Worker declares it and the deploy workflow passes it', () => {
  const base = deployConfig(committed(), ID, 'skippercast-feeds');
  assert.deepEqual(deployConfig(committed(), ID, 'skippercast-feeds', '', {environ: {COAST_FEEDS: ' ', COAST_TOKEN: 'secret'}}), base);
  const on = deployConfig(committed(), ID, 'skippercast-feeds', '', {environ: {COAST_FEEDS: ' nearshore,ocean '}});
  assert.deepEqual(on.vars, {...base.vars, COAST_FEEDS: 'nearshore,ocean'});
  assert.deepEqual({...on, vars: base.vars}, base, 'only vars change: no bindings');
  assert.deepEqual(COAST_VARS, ['COAST_FEEDS']);
  assert.deepEqual(coastVars({COAST_FEEDS: 'history', COAST_TOKEN: 'secret'}), {COAST_FEEDS: 'history'});
  assert.match(readFileSync(new URL('../server/env.ts', import.meta.url), 'utf8'), /^\s+COAST_FEEDS\?:/m, 'server/env.ts declares COAST_FEEDS');
  const workflow = readFileSync(new URL('../.github/workflows/deploy-cloudflare.yml', import.meta.url), 'utf8');
  assert.match(workflow, /^ {10}COAST_FEEDS: \$\{\{ vars\.COAST_FEEDS \}\}$/m, 'deploy-cloudflare.yml passes COAST_FEEDS');
});

test('visit vars: the visitor count is off unless its variable is set; the labels, names of businesses, are never a deploy variable', () => {
  const base = deployConfig(committed(), ID, 'skippercast-feeds'), on = deployConfig(committed(), ID, 'skippercast-feeds', '', {environ: {VISIT_COUNT: ' true ', VISIT_LABELS: '{"f1":"made up"}'}});
  assert.equal(base.vars?.VISIT_COUNT, undefined); assert.deepEqual(on.vars, {...base.vars, VISIT_COUNT: 'true'});
  const workflow = readFileSync(new URL('../.github/workflows/deploy-cloudflare.yml', import.meta.url), 'utf8');
  assert.match(workflow, /VISIT_COUNT: \$\{\{ vars\.VISIT_COUNT \}\}/); assert.doesNotMatch(workflow, /VISIT_LABELS/);
});

test('trip vars: the free limits are copied by name, declared, passed by the workflow, and never in the public receipt; the offer is no deploy variable', () => {
  const base = deployConfig(committed(), ID, 'skippercast-feeds'), environ = {TRIP_LIMITS_FROM: ' 2027-01-20T09:00-08:00 ', TRIP_OFFER: '[]', TRIP_TOKEN: 'secret'};
  assert.deepEqual(tripVars(environ, () => '  standIn: false,\n'), {TRIP_LIMITS_FROM: '2027-01-20T09:00-08:00'});
  assert.deepEqual(tripVars(environ, () => null), {}, 'a version from before the terms');
  // While the terms are the stand-in, the deploy itself refuses the limits. With the final text this line turns round.
  assert.throws(() => deployConfig(committed(), ID, 'skippercast-feeds', '', {environ}), /TRIP_LIMITS_FROM waits for the final terms/);
  assert.deepEqual(TRIP_VARS, ['TRIP_LIMITS_FROM']);
  assert.deepEqual(tripVars({TRIP_LIMITS_FROM: ' ', TRIP_OFFER: '[]'}), {});
  const env = readFileSync(new URL('../server/env.ts', import.meta.url), 'utf8'), workflow = readFileSync(new URL('../.github/workflows/deploy-cloudflare.yml', import.meta.url), 'utf8');
  assert.match(env, /^ +TRIP_OFFER\?:/m); assert.doesNotMatch(workflow, /TRIP_OFFER/);
  for (const name of TRIP_VARS) {
    assert.match(env, new RegExp(`^ +${name}\\?:`, 'm'));
    assert.match(workflow, new RegExp(`^ {10}${name}: \\$\\{\\{ vars\\.${name} \\}\\}$`, 'm'));
    assert.ok(!DEPLOY_PUBLIC_VARS.includes(name)); assert.ok(!Object.hasOwn(base.vars, name), 'and the committed settings have none');
  }
});

test('the CLI copies the fleet vars from the environment without ENABLE_ADVISOR', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrangler-config-')), out = join(dir, 'w.json'), cwd = fileURLToPath(new URL('..', import.meta.url));
  try {
    const run = spawnSync(process.execPath, ['scripts/wrangler_config.mjs', ID, 'skippercast-feeds', out, ''], {cwd, encoding: 'utf8',
      env: {...process.env, ENABLE_ADVISOR: '', ENABLE_QUEUES: '', FLEET_ENABLED: 'true', FLEET_MAP_ENABLED: '', FLEET_X_TOKEN: 'leak-me'}});
    assert.equal(run.status, 0, run.stderr);
    const config = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(config.vars.FLEET_ENABLED, 'true'); assert.equal(config.vars.FLEET_MAP_ENABLED, undefined);
    assert.doesNotMatch(readFileSync(out, 'utf8'), /leak-me/);
    assert.equal(config.queues, undefined);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
