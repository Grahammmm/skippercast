#!/usr/bin/env node
// The staging account (docs/staging.md): checks that the test key opens the test account and nothing else, then
// makes staging's database, two buckets and queues if they are missing. All checks come before the first write.
//   node scripts/staging/account.mjs usage          stops when R2 is at half of its free month
//   node scripts/staging/account.mjs prepare        prints the database id (and writes id= to GITHUB_OUTPUT)
//   node scripts/staging/account.mjs computing      prints how long the Worker's calls compute
//   node scripts/staging/account.mjs clock          prints how the clock test stands (staging_clock in seed.sql)
//   node scripts/staging/account.mjs entrance       prints the Coast Guard's Morro Bay report beside what staging made of it
//   node scripts/staging/account.mjs truth          prints staging's last three daily truth checks (server/truth-check.ts)
//   node scripts/staging/account.mjs address        prints staging's address (hidden in a public job log)
// Reads the account and token from CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN, which the workflow fills
// from BP_TEST_*. Prints names only.
import {createHash} from 'node:crypto';
import {appendFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {BUCKET, DATABASE, PRIVATE_BUCKET, PRODUCTION, QUEUES, READS_A_DAY, Refused, WORKER, guardEnvironment, guardSecrets} from './plan.mjs';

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

/** The approved test account: the SHA-256 of its id. The id itself is written down nowhere public. '' while none is approved. */
export const APPROVED = 'aed9d0e31bb63d2c263f48f51bcb85ae0ad84851a5f16dfb373f86f139a937e2';
export const fingerprint = account => createHash('sha256').update(String(account)).digest('hex');
/** Throws unless this is the approved account. While none is approved it only looks, says what the account holds, and stops. */
export async function approve(account, call, count, pin = APPROVED) {
  if (pin && fingerprint(account) === pin) return;
  if (pin) refuse("this isn't the approved test account");
  const {holds} = await inspect(call), r2 = await usage(call, count).catch(error => error instanceof Refused ? error.message : `R2: unexpected ${error.name}`);
  refuse(`no test account is approved yet, so nothing was made. Fingerprint ${fingerprint(account)}. It holds ${Object.entries(holds).map(([what, n]) => `${what}: ${n}`).join(', ')}. ${r2}`);
}

/** R2's free month. Above it Cloudflare bills the card on the account, so test runs stop at half. */
export const FREE = Object.freeze({'bytes stored': 10e9, 'writes and lists': 1e6, reads: 10e6});
const READS = ['HeadBucket', 'HeadObject', 'GetObject', 'UsageSummary', 'GetBucketEncryption', 'GetBucketLocation', 'GetBucketCors', 'GetBucketLifecycleConfiguration'];
const COSTLESS = ['DeleteObject', 'DeleteBucket', 'AbortMultipartUpload'];
/** This month's R2 operations by kind, or null when this key may not see them (it needs Account Analytics, read). */
export function counter(account, token, fetcher = fetch) {
  const ask = graph(account, token, fetcher);
  return async since => {
    const rows = (await ask('$since:Time!', 'r2OperationsAdaptiveGroups(limit:10000,filter:{datetime_geq:$since}){sum{requests}dimensions{actionType}}', {since}))?.r2OperationsAdaptiveGroups;
    return rows?.length ? rows : null;
  };
}
/** One question to Cloudflare's statistics, or null when this key may not see the answer. */
function graph(account, token, fetcher) {
  return async (types, fields, variables) => {
    const response = await fetcher('https://api.cloudflare.com/client/v4/graphql', {method: 'POST', redirect: 'error',
      headers: {Authorization: ['Bearer', token].join(' '), 'Content-Type': 'application/json'}, body: JSON.stringify({query: `query($account:string!,${types}){viewer{accounts(filter:{accountTag:$account}){${fields}}}}`, variables: {account, ...variables}})});
    const answer = await response.json().catch(() => null);
    return response.ok && answer && !answer.errors?.length ? answer.data?.viewer?.accounts?.[0] ?? null : null;
  };
}
/** What the staging Worker computed in the last day: the free plan allows 10 ms for each request. Never a reason to stop. */
export async function computing(account, token, fetcher = fetch, now = Date.now()) {
  const ask = graph(account, token, fetcher), variables = {since: new Date(now - 86_400_000).toISOString(), name: WORKER}, types = '$since:Time!,$name:string!', filter = 'filter:{datetime_geq:$since,scriptName:$name}';
  const ms = us => Number.isFinite(us) ? `${(us / 1000).toFixed(1)} ms` : 'unknown';
  const all = (await ask(types, `workersInvocationsAdaptive(limit:100,${filter}){sum{requests}quantiles{cpuTimeP50 cpuTimeP99}dimensions{status}}`, variables))?.workersInvocationsAdaptive;
  const timer = (await ask(types, `workersInvocationsScheduled(limit:200,${filter}){status cpuTimeUs datetime}`, variables))?.workersInvocationsScheduled;
  const lines = [all ? `Computing, all calls of the last day: ${all.map(r => `${r.dimensions?.status}: ${r.sum?.requests}, half under ${ms(r.quantiles?.cpuTimeP50)}, 99 of 100 under ${ms(r.quantiles?.cpuTimeP99)}`).join('; ') || 'none counted yet'}` : 'Computing: this key may not read the calls'];
  // Cloudflare says neither the address nor the longest call, but the minute tells a deploy's own steps from the rest.
  const slow = (await ask(types, `workersInvocationsAdaptive(limit:2000,${filter}){sum{requests}quantiles{cpuTimeP50 cpuTimeP99}dimensions{datetimeMinute}}`, variables))?.workersInvocationsAdaptive?.filter(r => r.dimensions?.datetimeMinute && r.quantiles?.cpuTimeP99 > 10_000).sort((a, b) => b.quantiles.cpuTimeP99 - a.quantiles.cpuTimeP99);
  if (slow?.length) lines.push(`Minutes whose 99th percentile is over 10 ms: ${slow.length} (a slower call in another minute doesn't show). The highest (UTC): ${slow.slice(0, 12).map(r => `${r.dimensions.datetimeMinute.slice(5, 16).replace('T', ' ')} ${r.sum?.requests} calls, half under ${ms(r.quantiles.cpuTimeP50)}, 99 of 100 under ${ms(r.quantiles.cpuTimeP99)}`).join('; ')}`);
  const times = timer?.map(r => r.cpuTimeUs).filter(Number.isFinite).sort((a, b) => a - b);
  lines.push(timer && !timer.length ? "The timer: Cloudflare's statistics hold no run. They can miss them: last_claimed below says when it last ran" : timer ? `The timer: ${timer.length} runs, ${timer.filter(r => r.status !== 'success').length} not successful${timer.some(r => r.status !== 'success') ? ` (${timer.filter(r => r.status !== 'success').map(r => `${r.datetime} ${r.status}`).join(', ')})` : ''}${times.length ? `, middle ${ms(times[times.length >> 1])}, longest ${ms(times.at(-1))}` : ''}` : 'The timer: this key may not read its runs');
  return lines.join('\n');
}
/** How the clock test stands. It only reads, and only this one view. */
export async function clock(call) {
  const {database} = await inspect(call);
  if (!database) refuse('there is no staging database yet');
  const row = (await call('read the clock test', `/accounts/{account}/d1/database/${database}/query`, {method: 'POST', body: {sql: 'SELECT * FROM staging_clock'}}))?.[0]?.results?.[0];
  if (!row) refuse('the clock test has no row');
  const line = `The clock test: ${['over', 'checked', 'first_missing', 'starts', 'last_claimed'].map(key => `${key} ${row[key] ?? 'none'}`).join(', ')}`;
  if (row.over === row.checked || !row.starts) return line;
  // Which quarter hours are not counted, and when their check ended after all.
  const ended = new Map((await call('read the counted checks', `/accounts/{account}/d1/database/${database}/query`, {method: 'POST', body: {sql: "SELECT slot,at FROM staging_checks WHERE owner='staging-clock' ORDER BY slot DESC LIMIT 400"}}))?.[0]?.results?.map(r => [Date.parse(r.slot), r.at]));
  const begin = Date.parse(row.starts.replace(' ', 'T') + 'Z'), slots = Array.from({length: row.over}, (_, i) => begin + i * 900_000).filter(at => { const end = Date.parse(ended.get(at)); return !(end >= at && end < at + 900_000); });   // the view's two bounds
  return `${line}\nNot in time: ${slots.map(at => `${new Date(at).toISOString()} (${ended.has(at) ? `ended ${ended.get(at)}` : 'no check'})`).join(', ')}`;
}
/** The last three daily truth checks, as staging's own timer stored them: made-up trips only. It only reads. */
export async function truth(call) {
  const {database} = await inspect(call);
  if (!database) refuse('there is no staging database yet');
  const rows = (await call('read the truth checks', `/accounts/{account}/d1/database/${database}/query`, {method: 'POST', body: {sql: 'SELECT day,finished_at,answered,total,green,misses,ages,message FROM truth_checks ORDER BY day DESC LIMIT 3'}}))?.[0]?.results;
  if (!rows?.length) refuse('no truth check is stored');
  return rows.flatMap(row => {
    const groups = new Map();
    for (const {species, reason} of JSON.parse(row.misses ?? '[]')) groups.set(`${species}: ${reason}`, (groups.get(`${species}: ${reason}`) ?? 0) + 1);
    return [`The truth check of ${row.day}: ${row.finished_at ? `${row.green ? 'green' : 'red'}, ${row.answered} of ${row.total} answered, finished ${row.finished_at}, minutes old ${row.ages ?? 'unknown'}` : 'no result'}`,
      ...[...groups].map(([what, n]) => `  not answered, ${n}: ${what}`), `  its message: ${JSON.stringify(row.message)}`];
  }).join('\n');
}
const BARS = 'https://www.weather.gov/source/pqr/barcams/AllBars.xml', TRIP = 'staging-trip-1';
const ENTRANCE = `SELECT b.report,b.restriction,b.missing,b.read_at,t.date,t.boat_length_ft,json_extract(t.last_assessment,'$.status') AS status,json_extract(t.last_assessment,'$.call.result') AS result,json_extract(t.last_assessment,'$.call.blocks') AS blocks,json_extract(t.last_assessment,'$.entrance.text') AS entrance,json_extract(t.last_assessment,'$.entrance.report') AS used,json_extract(t.last_assessment,'$.checked_at') AS checked_at,(SELECT slot||', ended '||at FROM staging_checks WHERE owner='staging-clock' ORDER BY slot DESC LIMIT 1) AS counted FROM trips t LEFT JOIN bar_reports b ON b.bar='morro-bay' WHERE t.id='${TRIP}'`;
/** The Coast Guard's Morro Bay report as weather.gov has it now, as staging stored it, and what staging's made-up trip there says. It only reads. */
export async function entrance(call, fetcher = fetch, clock = () => new Date()) {
  const {database} = await inspect(call);
  if (!database) refuse('there is no staging database yet');
  const row = (await call('read the entrance report', `/accounts/{account}/d1/database/${database}/query`, {method: 'POST', body: {sql: ENTRANCE}}))?.[0]?.results?.[0];
  if (!row) refuse('the made-up Morro Bay trip is not there');
  const response = await fetcher(BARS, {redirect: 'error', signal: AbortSignal.timeout(20000), headers: {'User-Agent': 'SkipperCast-staging (+https://skippercast.com)'}}).catch(() => null);
  const file = response?.ok ? await response.text().catch(() => null) : null, now = clock();
  // Shown as written, every entry of ours: server/bar-report.ts decides what counts, and a second reading here could only differ from it.
  const entries = (file ?? '').split('<barstatus>').slice(1).map(part => part.split('</barstatus>')[0]).filter(part => /<name>\s*morro bay/i.test(part));
  const shown = part => ['time', 'status', 'restrictions'].map(tag => `${tag} ${JSON.stringify(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(part)?.[1].slice(0, 300) ?? null)}`).join(', ');
  const pacific = at => new Intl.DateTimeFormat('en-US', {timeZone: 'America/Los_Angeles', dateStyle: 'short', timeStyle: 'long'}).format(at);
  const stored = text => { const r = JSON.parse(text ?? 'null'); return r ? `time ${JSON.stringify(pacific(r.at))}, status ${JSON.stringify(r.status)}, restrictions ${JSON.stringify(r.restrictions)}` : 'none'; };
  return ['The entrance report, to compare by eye',
    ...entries.length ? entries.map(part => `weather.gov, read ${now.toISOString()}: ${shown(part)}`) : [file === null ? `weather.gov: could not be read at ${now.toISOString()}` : `weather.gov, read ${now.toISOString()}: no entry of ours`],
    `Staging, read by the timer of ${row.read_at ?? 'never'}${row.missing ? ', our entry was missing' : ''}: ${stored(row.report)}`, `Staging, in force: ${stored(row.restriction)}`,
    // The Worker tries to read the file before it queues the checks of that quarter hour (server/trip-queue.ts). A read that
    // failed leaves the older timer's time above, so the read was in a quarter hour when that time and this check's slot and end are.
    `The latest recorded check, queued after its timer tried to read the file: ${row.counted ?? 'none'}`,
    `The trip's stored assessment of ${row.checked_at ?? 'never'} used: ${stored(row.used)}`,
    `The trip on ${row.date}, boat ${row.boat_length_ft ?? 'length not saved'}: ${row.status ?? 'not checked yet'}, may say ${row.result ?? 'nothing'}, blocked by ${row.blocks ?? 'none'}. ${row.entrance ?? 'No entrance line'}`].join('\n');
}
const sizes = value => Object.entries(value ?? {}).flatMap(([key, inner]) => typeof inner === 'object' ? sizes(inner) : /^(?:payload|metadata)Size$/.test(key) && Number.isFinite(inner) ? [inner] : []);
const sum = list => list.reduce((a, b) => a + b, 0);
/** One sentence about this month's use of R2, all buckets of the account together. Throws at half of anything free, and when the storage can't be read. */
export async function usage(call, count, now = new Date()) {
  const stored = await call('read how much R2 stores', '/accounts/{account}/r2/metrics'), standard = sizes(stored?.standard);
  if (!standard.length) refuse("R2 doesn't say how much it stores");
  if (sum(sizes(stored.infrequentAccess))) refuse('R2 holds files in the storage class that is never free');
  const rows = await count(`${now.toISOString().slice(0, 7)}-01T00:00:00Z`), of = kinds => sum(rows.filter(r => kinds(r.dimensions?.actionType)).map(r => r.sum?.requests ?? 0));
  const used = {'bytes stored': sum(standard), ...rows && {'writes and lists': of(kind => !READS.includes(kind) && !COSTLESS.includes(kind)), reads: of(kind => READS.includes(kind))}};
  for (const [what, n] of Object.entries(used)) if (n >= FREE[what] / 2) refuse(`R2 is at ${Math.floor(100 * n / FREE[what])}% of its free month (${what}). Test runs stop at 50%`);
  return `R2 this month: ${Object.entries(used).map(([what, n]) => `${n} ${what} of ${FREE[what]} free`).join(', ')}${rows ? '' : `. This key may not count operations; the Worker itself stops at ${READS_A_DAY} reads a day`}`;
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
  const zones = await call('list domains', '/zones?account.id={account}', {may: [400, 401, 403]});
  if (zones?.length) refuse(`this isn't the test account: it holds the domain ${zones[0].name}`);
  const databases = await call('list databases', '/accounts/{account}/d1/database?per_page=1000');
  const buckets = (await call('list buckets', '/accounts/{account}/r2/buckets?per_page=1000')).buckets.map(b => b.name);
  const queues = (await call('list queues', '/accounts/{account}/queues?per_page=100')).map(q => q.queue_name);
  const live = [...databases.map(d => d.name).filter(n => PRODUCTION.databases.includes(n)), ...buckets.filter(n => PRODUCTION.buckets.includes(n)), ...queues.filter(n => PRODUCTION.queues.includes(n))];
  if (live.length) refuse(`this isn't the test account: it holds production's ${live.join(', ')}`);
  // A key typed into the dashboard stays through every deploy, so it is looked for each time.
  if (workers.includes(WORKER)) guardSecrets((await call('list the staging Worker\'s keys', `/accounts/{account}/workers/scripts/${WORKER}/secrets`)).map(s => s.name));
  const holds = {Workers: workers.length, domains: zones ? 0 : 'this key may not look', databases: databases.length, buckets: buckets.length, queues: queues.length};
  return {subdomain, holds, database: databases.find(d => d.name === DATABASE)?.uuid, buckets: [BUCKET, PRIVATE_BUCKET].filter(b => buckets.includes(b)), queues: QUEUES.filter(q => queues.includes(q))};
}

/** Makes what is missing, after every check has passed. Returns the database id. */
export async function prepare(call, log = console.log) {
  const found = await inspect(call);
  let id = found.database;
  if (!id) { id = (await call('make the database', '/accounts/{account}/d1/database', {method: 'POST', body: {name: DATABASE}})).uuid; log(`Made the database ${DATABASE}`); }
  for (const name of [BUCKET, PRIVATE_BUCKET]) if (!found.buckets.includes(name)) { await call('make a bucket', '/accounts/{account}/r2/buckets', {method: 'POST', body: {name}}); log(`Made the bucket ${name}`); }
  for (const queue_name of QUEUES) if (!found.queues.includes(queue_name)) { await call('make a queue', '/accounts/{account}/queues', {method: 'POST', body: {queue_name}}); log(`Made the queue ${queue_name}`); }
  return id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    guardEnvironment(process.env);
    const keys = [process.env.CLOUDFLARE_ACCOUNT_ID, process.env.CLOUDFLARE_API_TOKEN], call = api(...keys), count = counter(...keys), command = process.argv[2];
    await approve(keys[0], call, count);
    const output = line => { if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line + '\n'); else console.log(line); };
    if (command === 'usage') console.log(await usage(call, count));
    else if (command === 'computing') console.log(await computing(...keys));
    else if (command === 'clock') console.log(await clock(call));
    else if (command === 'entrance') console.log(await entrance(call));
    else if (command === 'truth') console.log(await truth(call));
    else if (command === 'prepare') output(`id=${await prepare(call)}`);
    else if (command === 'address') {
      const {subdomain} = await inspect(call);
      // The repository's job logs are public and staging's address isn't: GitHub hides it from here on.
      if (process.env.GITHUB_ACTIONS === 'true') console.log(`::add-mask::${subdomain}`);
      output(`site=https://${WORKER}.${subdomain}.workers.dev`);
    } else refuse('use usage, computing, clock, entrance, truth, prepare or address');
  } catch (error) {
    // Anything but our own sentence could repeat a value, so only its kind is shown.
    console.error(`::error::${error instanceof Refused ? error.message : `Staging stopped: unexpected ${error.name}`}`);
    process.exitCode = 1;
  }
}
