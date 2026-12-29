#!/usr/bin/env node
// Write the deploy-time Wrangler config: wrangler.jsonc with the real D1 id and
// bucket names filled in, and optionally the custom domains the Worker serves.
// Usage:
//   node scripts/wrangler_config.mjs <d1-database-id> <feeds-bucket> [out] [domains]
// <domains> is a comma-separated host list (CUSTOM_DOMAINS, e.g.
// "skippercast.com,www.skippercast.com"); empty means workers.dev only.
// Optional features, switched on by environment variables (repository variables
// in the deploy workflow), add their bindings only when set to "true":
//   ENABLE_QUEUES     the trip-check queue and its dead-letter queue (server/trip-queue.ts)
//   ENABLE_ANALYTICS  the Workers Analytics Engine dataset skippercast_events (server/analytics.ts)
//   ENABLE_ADVISOR    the Text Advisor's private media bucket and queue pair (docs/plans/text-advisor/)
//   ENABLE_PRIVATE_ADMIN  the owner's private pages (server/routes/admin.ts)
// and one switched off the same way:
//   WORKERS_INVOCATION_LOGS  "false" turns off Workers Logs' per-request invocation log (its
//                     message is the request URL, so a path secret such as the BlueBubbles webhook
//                     token would sit in it; docs/legal/threat-model.md § 9.1). Our own log lines,
//                     errors and exceptions are still kept.
// With ENABLE_ADVISOR, TEXT_ADVISOR_ENABLED and every ADVISOR_* variable set in
// the environment are copied into the Worker's vars (never a secret). The charter
// fleet has no bindings, so its FLEET_VARS (FLEET_ENABLED, FLEET_MAP_ENABLED, FLEET_PUBLIC_HEAT_ENABLED) are copied whenever set
// (docs/plans/charter-fleet/design.md § 16), and so are the coast snapshots' COAST_FEEDS (COAST_VARS; FE-84).
// Comments are removed by a string-aware scanner, so "//" inside a value (the
// $schema path, a URL) is never mistaken for a comment.
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export function stripJsonComments(text) {
  let out = '', i = 0, inString = false;
  while (i < text.length) {
    const c = text[i], next = text[i + 1];
    if (inString) {
      out += c;
      if (c === '\\') { out += next ?? ''; i += 2; continue; }
      if (c === '"') inString = false;
      i++;
    } else if (c === '"') { inString = true; out += c; i++; }
    else if (c === '/' && next === '/') { while (i < text.length && text[i] !== '\n') i++; }
    else if (c === '/' && next === '*') { const end = text.indexOf('*/', i + 2); if (end < 0) throw Error('unterminated block comment'); i = end + 2; }
    else { out += c; i++; }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');   // tolerate trailing commas
}

// A bare lower-case hostname with at least one dot: no scheme, port, path or wildcard.
const HOST = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function customDomains(list = '') {
  const hosts = String(list).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  for (const host of hosts) if (!HOST.test(host)) throw Error(`not a custom domain hostname: ${host}`);
  return [...new Set(hosts)];
}

// Cloudflare Queues for trip checks (docs/cloudflare.md). A message holds a few
// owners (OWNERS_PER_MESSAGE in server/trip-queue.ts) and a consumer run takes one
// message, so it stays within the free plan's 50 D1 queries; at most 5 runs at
// once. A message that fails 3 retries goes to the dead-letter queue, whose
// consumer logs and drops it.
export const TRIP_QUEUES = {
  producers: [{queue: 'skippercast-trip-checks', binding: 'TRIP_QUEUE'}],
  consumers: [
    {queue: 'skippercast-trip-checks', max_batch_size: 1, max_batch_timeout: 5, max_retries: 3, max_concurrency: 5,
      retry_delay: 30, dead_letter_queue: 'skippercast-trip-checks-dlq'},
    {queue: 'skippercast-trip-checks-dlq', max_batch_size: 25, max_batch_timeout: 30, max_retries: 0, max_concurrency: 1},
  ],
};

// Workers Analytics Engine: the dataset is created by Cloudflare on first write.
export const ANALYTICS_DATASETS = [{binding: 'ANALYTICS', dataset: 'skippercast_events'}];

// The owner's private pages: a Worker of the private repository without a public address. Only this binding opens
// its door "Admin". A deploy fails while that Worker is missing; with the variable off, the site deploys without it.
export const PRIVATE_ADMIN = [{binding: 'PRIVATE_ADMIN', service: 'skippercast-private-admin', entrypoint: 'Admin'}];

// Text Advisor queue (docs/plans/text-advisor/01-architecture.md): its own consumer
// entry, not shared with trip checks. Up to 10 inbound messages a batch, at most 2
// batches at once; 3 retries 20 s apart, then the dead-letter queue, whose
// consumer logs, acks and sends at most one apology an hour.
export const ADVISOR_QUEUES = {
  producers: [{queue: 'skippercast-advisor', binding: 'ADVISOR_QUEUE'}],
  consumers: [
    {queue: 'skippercast-advisor', max_batch_size: 10, max_batch_timeout: 5, max_retries: 3, max_concurrency: 2,
      retry_delay: 20, dead_letter_queue: 'skippercast-advisor-dlq'},
    {queue: 'skippercast-advisor-dlq', max_batch_size: 25, max_batch_timeout: 30, max_retries: 0, max_concurrency: 1},
  ],
};
// Private bucket for advisor media (originals with EXIF stripped, derived files).
export const ADVISOR_BUCKET = {binding: 'ADVISOR_MEDIA', bucket_name: 'skippercast-advisor-media'};
// Worker secrets the advisor uses (01 secrets table). A deploy variable with one of
// these names is a mistake that would publish the secret in plain vars: refuse it.
// Only ADVISOR_* names can reach vars, so the ADVISOR_* secrets (ADVISOR_WEBHOOK_TOKEN,
// ADVISOR_PHONE_KEY) must reach cloudflare_deploy.sh under another source name, e.g.
// SECRET_ADVISOR_PHONE_KEY mapped in its secrets list, like WATCHDOG_GITHUB_TOKEN -> GITHUB_TOKEN.
export const ADVISOR_SECRETS = new Set(['ANTHROPIC_API_KEY', 'ADVISOR_WEBHOOK_TOKEN', 'BLUEBUBBLES_URL', 'BLUEBUBBLES_PASSWORD',
  'CF_ACCESS_CLIENT_ID', 'CF_ACCESS_CLIENT_SECRET', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM',
  'HERMES_VISION_URL', 'HERMES_VISION_TOKEN', 'META_APP_ID', 'META_APP_SECRET', 'META_VERIFY_TOKEN', 'META_IG_USER_ID',
  'META_IG_TOKEN', 'META_PAGE_ID', 'META_PAGE_TOKEN', 'ADVISOR_PHONE_KEY', 'CF_ANALYTICS_TOKEN', 'R2_ADVISOR_TOKEN', 'ADVISOR_WEB_INVITE']);
// Advisor vars that are not ADVISOR_*-prefixed but belong to it (01 runtime-vars table).
const ADVISOR_VARS = new Set(['TEXT_ADVISOR_ENABLED', 'BLUEBUBBLES_PRIVATE_API']);

/** The advisor's plain vars from an environment: TEXT_ADVISOR_ENABLED, BLUEBUBBLES_PRIVATE_API and ADVISOR_*, non-empty only. */
export function advisorVars(environ = {}) {
  const vars = {};
  for (const [key, value] of Object.entries(environ).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (!(ADVISOR_VARS.has(key) || key.startsWith('ADVISOR_'))) continue;
    if (ADVISOR_SECRETS.has(key)) throw Error(`${key} is a secret and must not be a deploy variable`);
    if (typeof value === 'string' && value.trim() !== '') vars[key] = value.trim();
  }
  return vars;
}

// The charter fleet's plain vars, by name: an allowlist, not a prefix, so a future
// FLEET_* secret can never be published as a plain var.
export const FLEET_VARS = ['FLEET_ENABLED', 'FLEET_MAP_ENABLED', 'FLEET_PUBLIC_HEAT_ENABLED'];

/** The allowlisted `names` from an environment, trimmed, non-empty only. */
function pickVars(names, environ = {}) {
  const vars = {};
  for (const key of names) {
    const value = environ[key];
    if (typeof value === 'string' && value.trim() !== '') vars[key] = value.trim();
  }
  return vars;
}

/** The charter fleet's plain vars from an environment: FLEET_VARS only, non-empty only (server/fleet/settings.ts). */
export function fleetVars(environ = {}) { return pickVars(FLEET_VARS, environ); }

// FE-84: the coast snapshot sources served from SkipperCast's feeds instead of the Fish Worker
// (server/coast-data.ts coastFeeds); unset means every source from Fish. No bindings.
export const COAST_VARS = ['COAST_FEEDS'];

/** The coast snapshots' plain vars from an environment: COAST_VARS only, non-empty only. */
export function coastVars(environ = {}) { return pickVars(COAST_VARS, environ); }

// K-11: the moment the free limits of saved trips count from (server/cover.ts). Unset means none. The terms of the offer, TRIP_OFFER, are a secret
// of the Worker and no variable here: a variable's value can stand in this public repository's deploy log, and they hold prices and dates.
export const TRIP_VARS = ['TRIP_LIMITS_FROM'];

/** The setting of the paid trip watch from an environment: TRIP_VARS only, non-empty only. */
export function tripVars(environ = {}, read = termsOfVersion) {
  if (environ.TERMS_STAND_IN) throw Error('TERMS_STAND_IN is for tests and a test copy: nobody accepts words that no lawyer has cleared');
  const vars = pickVars(TRIP_VARS, environ);
  // The messages of a watched trip link to its page, and a watch asks for the terms first (server/terms.ts).
  if (!vars.TRIP_LIMITS_FROM) return vars;
  const terms = read();
  if (terms === null) return {};
  if (STAND_IN.test(terms)) throw Error('TRIP_LIMITS_FROM waits for the final terms (web/trip-page-terms.ts)');
  return vars;
}
const STAND_IN = /^\s*standIn: true,$/m;
// From the version that is deployed, as wrangler.jsonc: this script itself may run from another place. Null: a version from before the terms, which knows no limits either.
const termsOfVersion = () => existsSync('web/trip-page-terms.ts') ? readFileSync('web/trip-page-terms.ts', 'utf8') : null;

// K-18: the visitor count (server/visits.ts). Unset means that nobody is counted. Set it only once the privacy notice that names the count is live.
export const VISIT_VARS = ['VISIT_COUNT'];

/** The visitor count's plain var from an environment: VISIT_VARS only, non-empty only. */
export function visitVars(environ = {}) { return pickVars(VISIT_VARS, environ); }

// SkipperCast Chat's plain settings (release/chat), by name. All unset means Chat is off. Its keys
// are Worker secrets and never pass through here.
export const CHAT_VARS = ['CHAT_ENABLED', 'CHAT_DEVICE_TOOLS', 'CHAT_TURNSTILE_SITE', 'CHAT_AI_ENABLED',
  'CHAT_PRIVACY_APPROVED', 'CHAT_AI_FUNDING', 'CHAT_FEATURE_CATCH', 'CHAT_READER_ENABLED'];

/** Chat's plain vars from an environment: CHAT_VARS only, non-empty only. */
export function chatVars(environ = {}) { return pickVars(CHAT_VARS, environ); }

// Chat's limits and records live in a Worker of their own (release/chat/store.json), so the site
// never adds, moves or drops a storage class. Cloudflare refuses a site that points at a missing
// Worker, so the site points there only once Chat has a setting.
const CHAT_STORE = {bindings: [['CHAT_ROOM', 'ChatRoom'], ['CHAT_INBOX', 'ChatInbox'], ['CHAT_CONSENT', 'ChatConsent']]
  .map(([name, class_name]) => ({name, class_name, script_name: 'skippercast-chat-store'}))};

// Public deploy receipt: enumerate names, never prefixes. Advisor phone/contact
// settings and future *_ENABLED names are deliberately not public by default.
export const DEPLOY_PUBLIC_VARS = Object.freeze([
  'COAST_FEEDS', 'ENABLE_QUEUES', 'ENABLE_ANALYTICS', 'ENABLE_ADVISOR',
  'TEXT_ADVISOR_ENABLED', 'ADVISOR_REPLIES_ENABLED', 'ADVISOR_SOCIAL_ENABLED', 'ADVISOR_INBOX_ENABLED',
  'FLEET_ENABLED', 'FLEET_MAP_ENABLED', 'CUSTOM_DOMAINS', 'WORKERS_INVOCATION_LOGS',
  'CHAT_ENABLED', 'CHAT_AI_ENABLED', 'CHAT_FEATURE_CATCH', 'CHAT_READER_ENABLED',
]);

// A name that looks like a credential can never be in the public receipt, whoever edits the list.
export const SECRET_NAME = /secret|token|key|password/i;
const secretLike = DEPLOY_PUBLIC_VARS.filter(name => SECRET_NAME.test(name));
if (secretLike.length) throw Error(`DEPLOY_PUBLIC_VARS names look like secrets: ${secretLike.join(', ')}`);

export function deploySnapshot(commit, environ = {}) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw Error('deploy snapshot requires a full commit SHA');
  return {commit, variables: Object.fromEntries(DEPLOY_PUBLIC_VARS.map(name =>
    [name, typeof environ[name] === 'string' ? environ[name].trim() : '']))};
}

export function deploySummary(snapshot) {
  // Re-apply the allow-list even when reading a receipt from disk.
  const {commit, variables} = deploySnapshot(snapshot.commit, snapshot.variables);
  const escape = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\|/g, '&#124;').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;');
  return ['### Deployed production switches', '',
    'Configured values from `/deploy.json`; `(unset)` means no override, not necessarily disabled.', '',
    '| Variable | Value |', '| --- | --- |', `| Deployed commit | <code>${commit}</code> |`,
    ...Object.entries(variables).map(([name, value]) => `| ${name} | ${value ? `<code>${escape(value)}</code>` : '(unset)'} |`),
    '',
  ].join('\n');
}

/** {queues, analytics, advisor, privateAdmin} from environment variables; "true" (any case) turns a feature on. */
export function features(environ = {}) {
  const on = name => String(environ[name] ?? '').trim().toLowerCase() === 'true';
  const off = name => String(environ[name] ?? '').trim().toLowerCase() === 'false';
  return {queues: on('ENABLE_QUEUES'), analytics: on('ENABLE_ANALYTICS'), advisor: on('ENABLE_ADVISOR'), privateAdmin: on('ENABLE_PRIVATE_ADMIN'), invocationLogs: !off('WORKERS_INVOCATION_LOGS')};
}

export function deployConfig(text, databaseId, bucket, domains = '', {queues = false, analytics = false, advisor = false, privateAdmin = false, invocationLogs = true, environ = {}} = {}) {
  if (!/^[0-9a-f-]{36}$/.test(databaseId)) throw Error(`not a D1 database id: ${databaseId}`);
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) throw Error(`not an R2 bucket name: ${bucket}`);
  const config = JSON.parse(stripJsonComments(text));
  config.d1_databases[0].database_id = databaseId;
  config.r2_buckets[0].bucket_name = bucket;
  // The workers.dev address stays on as the staging and fallback URL, with or
  // without custom domains (Wrangler would otherwise turn it off once routes exist).
  config.workers_dev = true;
  const hosts = customDomains(domains);
  if (hosts.length) config.routes = hosts.map(pattern => ({pattern, custom_domain: true}));
  if (queues) config.queues = structuredClone(TRIP_QUEUES);
  if (analytics) config.analytics_engine_datasets = structuredClone(ANALYTICS_DATASETS);
  if (privateAdmin) config.services = structuredClone(PRIVATE_ADMIN);
  // Workers Logs keeps our own lines; only the automatic per-request record (with the URL) goes.
  if (!invocationLogs) config.observability = {...config.observability, logs: {...config.observability?.logs, invocation_logs: false}};
  if (advisor) {
    const extra = structuredClone(ADVISOR_QUEUES);
    config.queues = config.queues
      ? {producers: [...config.queues.producers, ...extra.producers], consumers: [...config.queues.consumers, ...extra.consumers]}
      : extra;
    config.r2_buckets.push({...ADVISOR_BUCKET});
    config.vars = {...config.vars, ...advisorVars(environ)};
  }
  const chat = chatVars(environ);
  if (Object.keys(chat).length) config.durable_objects = structuredClone(CHAT_STORE);
  // Cloudflare's AI, for Chat's danger reader (release/chat/worker/chat-reader.mjs) and nothing else.
  if (chat.CHAT_READER_ENABLED === '1') config.ai = {binding: 'AI'};
  const switches = {...fleetVars(environ), ...coastVars(environ), ...tripVars(environ), ...visitVars(environ), ...pickVars(['PUBLIC_PAGES_ENABLED'], environ), ...chat};
  if (Object.keys(switches).length) config.vars = {...config.vars, ...switches};
  return config;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--snapshot') {
    // Written after pnpm build, which clears dist/client, and before Wrangler uploads assets.
    const snapshot = deploySnapshot(process.argv[3], process.env);
    const rollout = `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
    // Disambiguate manual redeploys of the same commit; never copy arbitrary env values.
    if (/^\d+-\d+$/.test(rollout)) snapshot.rollout = rollout;
    writeFileSync(process.argv[4], JSON.stringify(snapshot, null, 2) + '\n');
  } else if (process.argv[2] === '--summary') {
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, deploySummary(JSON.parse(readFileSync(process.argv[3], 'utf8'))), {flag: 'a'});
  } else {
    const [databaseId, bucket, out = 'wrangler.deploy.jsonc'] = process.argv.slice(2);
    const enabled = features(process.env);
    const config = deployConfig(readFileSync('wrangler.jsonc', 'utf8'), databaseId || '', bucket || '', process.argv[5] || '', {...enabled, environ: process.env});
    writeFileSync(out, JSON.stringify(config, null, 2) + '\n');
    const on = Object.keys(enabled).filter(k => enabled[k]);
    console.log(`Wrote ${out}${on.length ? ` (with ${on.join(', ')})` : ''}`);
  }
}
