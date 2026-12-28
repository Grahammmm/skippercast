// A simulated clock for saved trips: the real cron, queue consumer and trip check on a memory database, with a made-up forecast, made-up NWS
// alerts, made-up Coast Guard reports, a made-up push service and made-up people. Nothing leaves the process. Used by tests/test_trip_clock.mjs,
// tests/test_trip_clock_bar.mjs and tests/test_truth_check.mjs.
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {TRIP_QUEUES} from '../../scripts/wrangler_config.mjs';
const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const region = read('../../regions/morro-bay/region.json');
globalThis.REGIONS = {'morro-bay': region};
globalThis.DEPLOYMENT = read('../../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: worker} = await import('../../server/index.ts');
const {RAW, useBucket} = await import('../../server/feeds.ts');
const {BAR_REPORT_URL} = await import('../../server/bar-report-read.ts');

export const MINUTE = 60000, HOUR = 3600000, TICK = 15 * MINUTE;
/** D1 queries one Worker run may make on Cloudflare's free plan; a batch() is one. */
export const D1_QUERIES = 50;
const QUEUE = TRIP_QUEUES.consumers[0];
const BARS = readFileSync(new URL('../fixtures/bar-report/allbars-20261221.xml', import.meta.url), 'utf8'), OURS = /<barstatus>\s*<name>Morro Bay<\/name>[\s\S]*?<\/barstatus>/;
/** The Coast Guard's file with our entry as given, timed `at`. */
export const bars = (at, status, words = '', remarks = 'MADE UP.') => BARS.replace(OURS, () => `<barstatus><name>Morro Bay</name><time>${new Intl.DateTimeFormat('en-US', {timeZone: 'America/Los_Angeles', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', hourCycle: 'h23'}).format(at).replace(', ', ' ')}</time><status>${status}</status><restrictions>${words}</restrictions><conditions>${remarks}</conditions></barstatus>`);
const PUSH = 'https://fcm.googleapis.com/fcm/send/', KNOTS = ['wind_speed_10m', 'wind_gusts_10m'];
const b64url = bytes => Buffer.from(bytes).toString('base64url');
const key = usage => crypto.subtle.generateKey({name: usage === 'sign' ? 'ECDSA' : 'ECDH', namedCurve: 'P-256'}, true, [usage]);
const jwk = async k => b64url(new Uint8Array(await crypto.subtle.exportKey('raw', k)));
const signing = await key('sign'), device = await key('deriveBits');
const VAPID = {VAPID_PUBLIC_KEY: await jwk(signing.publicKey), VAPID_PRIVATE_KEY: (await crypto.subtle.exportKey('jwk', signing.privateKey)).d};
const p256dh = await jwk(device.publicKey);

const MIGRATIONS = read('../../drizzle/meta/_journal.json').entries.map(({tag}) => readFileSync(new URL(`../../drizzle/${tag}.sql`, import.meta.url), 'utf8'));

/** One NWS notice, as api.weather.gov writes it. */
export const notice = (event, zone, onset, ends) => ({properties: {status: 'Actual', messageType: 'Alert', event, geocode: {UGC: [zone]},
  onset: new Date(onset).toISOString(), effective: new Date(onset).toISOString(), ends: new Date(ends).toISOString(), expires: new Date(ends).toISOString()}});

/** The clock starts at `start`. `t` is the test: its mock clock is the only clock the server code sees. */
export function clock(t, start) {
  t.mock.timers.enable({apis: ['Date'], now: start});
  const sql = new DatabaseSync(':memory:'), queued = [], delays = [], logs = [];
  for (const migration of MIGRATIONS) sql.exec(migration);
  // The database's own clock is the same one.
  sql.function('unixepoch', {varargs: true}, (...a) => { if (a.join() !== 'subsec') throw Error('unixepoch: only the time now'); return Date.now() / 1000; });
  // One batch at a time, whole, as D1 runs them.
  let last = Promise.resolve(), used = null;   // `used`: D1 queries of the Worker run that is going on
  const call = () => { if (used !== null && ++used > D1_QUERIES) throw Error('Too many API requests by single Worker invocation'); };
  const invoke = async (what, run) => { used = 0; s.running = what; try { await run(); } finally { s.runs.push({what, queries: used}); used = s.running = null; } };
  const DB = {prepare(query) { let args = []; const statement = sql.prepare(query); return {query, bind(...a) { args = a; return this; }, runNow() {
      // As D1: a change with RETURNING gives its rows too.
      if (!statement.columns().length) return {results: [], meta: {changes: Number(statement.run(...args).changes)}};
      const results = statement.all(...args); return {results, meta: {changes: /^\s*(SELECT|WITH)/.test(query) ? 0 : results.length}};
    },
    async first(column) { call(); const row = statement.get(...args) ?? null; return row && column ? row[column] : row; }, async all() { call(); return {results: statement.all(...args)}; }, async run() { call(); return this.runNow(); }}; },
  async batch(list) { call(); return last = last.catch(() => {}).then(() => { sql.exec('BEGIN'); try { const out = list.map(q => q.runNow()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } }); }};
  const s = {
    sql, now: start, pushes: [], nwsReads: [], barReads: 0,
    /** The kind of Worker run going on. The cron's own zone reads, for the daily truth check, are in `truthReads`; `nwsReads` are the saved trips'. */ running: null, truthReads: [],
    /** Every Worker run with its D1 queries, every delivery of a queue message, and what the dead-letter queue got. */ runs: [], deliveries: [], dead: [],
    /** The bar report file: a text, null (not there), or an error to throw. Until a test sets it, "No Restrictions", new at every read. */ bar: undefined,
    /** The forecast is built every half hour until it stops; null: it can't be read at all. */ built: undefined, readable: true,
    /** How far ahead the models reach, hours, and how old their run is. `without`: the model that failed. */ reach: 120, runAge: 6, without: null,
    wind: () => 5, sea: () => 2,
    /** Optional saved forecast, daily season rules and live buoy readings. */ saved: null, daily: {}, live: null,
    /** Zone to its notices; a zone in `deaf` does not answer. */ alerts: {}, deaf: new Set(), /** Changes an answer of NWS before it goes out: (zones, {body, at}). */ nws: null, pushStatus: 201,
  };
  const FEEDS = {async get(k) {
    const build = s.built ?? Math.floor(s.now / (30 * MINUTE)) * 30 * MINUTE, url = RAW + k;
    const value = url === region.daily_feed ? s.daily : url === region.conditions_feed ? s.live : !s.readable ? null : url === region.intelligence_feed ? s.saved ? {...s.saved, completed_at: new Date(build).toISOString()} : intelligence(build) : k === 'conditions/latest.json' ? {completed_at: new Date(build).toISOString()} : null;
    return value && {json: async () => value};
  }};
  function intelligence(build) {
    const first = Math.floor(build / (24 * HOUR)) * 86400, time = Array.from({length: s.reach + 24}, (_, i) => first + i * 3600), run = Math.floor((build - s.runAge * HOUR) / HOUR) * 3600;
    const hourly = {time, visibility: time.map(() => 20000), weather_code: time.map(() => 0), wave_period: time.map(() => 9), wind_wave_height: time.map(() => .5), wind_direction_10m: time.map(() => 300),
      wave_height: time.map(e => s.sea(e * 1000)), ...Object.fromEntries(KNOTS.map((k, i) => [k, time.map(e => s.wind(e * 1000) + 2 * i)]))};
    const hourly_units = {time: 'unixtime', wind_speed_10m: 'kn', wind_gusts_10m: 'kn', wind_direction_10m: '°', visibility: 'm', weather_code: 'wmo code', wave_height: 'ft', wave_period: 's', wind_wave_height: 'ft'};
    const ids = ['gfs_global', 'ecmwf_ifs025', 'ncep_gfswave016', 'ecmwf_wam'], point = {hourly, hourly_units};
    return {region_id: region.id, completed_at: new Date(build).toISOString(), sources: Object.fromEntries(ids.map(id => ['model-' + id, {status: id === s.without ? 'failed' : 'ok'}])),
      forecast: {requested_points: region.forecast_points.map(p => [p.id, p.latitude, p.longitude]), models: Object.fromEntries(ids.map(id => [id, {meta: {last_run_initialisation_time: run, data_end_time: time.at(-1)}, data: region.forecast_points.map(() => point)}]))}};
  }
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input.url ?? input);
    if (url.startsWith(PUSH)) { s.pushes.push({owner: url.slice(PUSH.length), at: s.now}); return new Response(null, {status: s.pushStatus}); }
    if (url === BAR_REPORT_URL) {
      s.barReads++; const file = s.bar === undefined ? bars(s.now, 'No Restrictions', 'No Restrictions') : s.bar;
      if (file instanceof Error) throw file;
      return file === null ? new Response('no', {status: 503}) : new Response(file);
    }
    if (!url.startsWith('https://api.weather.gov/alerts/active?zone=')) return new Response('{}', {status: 503});
    const zones = new URL(url).searchParams.get('zone').split(',');
    (s.running === 'cron' ? s.truthReads : s.nwsReads).push(...zones);
    if (zones.some(z => s.deaf.has(z))) return new Response('{}', {status: 503});
    const answer = {body: {type: 'FeatureCollection', updated: new Date(s.now).toISOString(), features: zones.flatMap(z => s.alerts[z] ?? [])}, at: s.now};
    s.nws?.(zones, answer);
    return new Response(JSON.stringify(answer.body), {headers: {'Content-Type': 'application/geo+json', Date: new Date(answer.at).toUTCString()}});
  });
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...args) => logs.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')));
  t.after(() => { useBucket({}); sql.close(); });
  const env = {...VAPID, TERMS_STAND_IN: 'true', DB, FEEDS, TRIP_QUEUE: {sendBatch: async list => { queued.push(...list.map(m => m.body)); delays.push(...list.filter(m => m.delaySeconds).map(m => m.delaySeconds)); }}};
  const set = now => { s.now = now; t.mock.timers.setTime(now); };
  return Object.assign(s, {env, queued, delays, logs, set,
    /** A made-up person's trip, with one phone. */
    trip(owner, date, start_hour, end_hour, extra = {}) {
      const row = {id: 'trip-' + owner, owner, region: region.id, point: 'central', species: 'reef', date, start_hour, end_hour, wind_limit: 12, gust_limit: 18, sea_limit: 6, created_at: new Date(s.now).toISOString(), ...extra}, keys = Object.keys(row);
      sql.prepare(`INSERT INTO trips(${keys}) VALUES(${keys.map(() => '?')})`).run(...Object.values(row));
      s.phone(owner);
    },
    phone(owner) { sql.prepare('INSERT INTO subscriptions(id,owner,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?,?)').run('sub-' + owner, owner, PUSH + owner, p256dh, 'a'.repeat(22), new Date(s.now).toISOString()); },
    /** The queue's consumer until no message waits, as Cloudflare runs it: max_batch_size to a run, and after max_retries to the dead-letter queue. No time passes. */
    async deliver(on = env) {
      const waiting = [], take = () => waiting.push(...queued.splice(0).map(body => ({body, attempts: 1})));
      for (take(); waiting.length; take()) {
        const messages = waiting.splice(0, QUEUE.max_batch_size).map(({body, attempts}) => ({body, attempts, ack() {}, retry(options) {
          if (options?.delaySeconds) delays.push(options.delaySeconds);
          if (attempts > QUEUE.max_retries) s.dead.push(body); else waiting.push({body, attempts: attempts + 1});
        }}));
        s.deliveries.push(...messages.map(m => m.body));
        const email = messages.length === 1 && messages[0].body?.email === true;
        await invoke(email ? 'email' : 'consumer', () => worker.queue({queue: QUEUE.queue, messages}, on));
      }
    },
    /** One quarter hour: the cron at `now`, then its queue. */
    async tick(now = s.now) { set(now); await invoke('cron', () => worker.scheduled({scheduledTime: now, cron: '*/15 * * * *'}, env, {waitUntil() {}})); await s.deliver(); },
    async run(until, each = () => {}) { for (let now = s.now; now <= until; now += TICK) { each(now); await s.tick(now); } },
    said: owner => sql.prepare('SELECT kind,message,status,created_at FROM alert_events WHERE owner=? ORDER BY created_at,rowid').all(owner).map(r => ({...r, at: Date.parse(r.created_at)})),
    stored: owner => JSON.parse(sql.prepare('SELECT last_assessment FROM trips WHERE owner=?').get(owner).last_assessment)});
}
