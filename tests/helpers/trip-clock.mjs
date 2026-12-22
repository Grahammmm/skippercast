// A simulated clock for saved trips: the real cron, queue consumer and trip check on a memory database, with a made-up forecast, made-up NWS
// alerts, a made-up push service and made-up people. Nothing leaves the process. Used by tests/test_trip_clock.mjs.
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const region = read('../../regions/morro-bay/region.json');
globalThis.REGIONS = {'morro-bay': region};
globalThis.DEPLOYMENT = read('../../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: worker} = await import('../../server/index.ts');
const {RAW, useBucket} = await import('../../server/feeds.ts');

export const MINUTE = 60000, HOUR = 3600000, TICK = 15 * MINUTE;
const PUSH = 'https://fcm.googleapis.com/fcm/send/', KNOTS = ['wind_speed_10m', 'wind_gusts_10m'];
const b64url = bytes => Buffer.from(bytes).toString('base64url');
const key = usage => crypto.subtle.generateKey({name: usage === 'sign' ? 'ECDSA' : 'ECDH', namedCurve: 'P-256'}, true, [usage]);
const jwk = async k => b64url(new Uint8Array(await crypto.subtle.exportKey('raw', k)));
const signing = await key('sign'), device = await key('deriveBits');
const VAPID = {VAPID_PUBLIC_KEY: await jwk(signing.publicKey), VAPID_PRIVATE_KEY: (await crypto.subtle.exportKey('jwk', signing.privateKey)).d};
const p256dh = await jwk(device.publicKey);

/** One NWS notice, as api.weather.gov writes it. */
export const notice = (event, zone, onset, ends) => ({properties: {status: 'Actual', messageType: 'Alert', event, geocode: {UGC: [zone]},
  onset: new Date(onset).toISOString(), effective: new Date(onset).toISOString(), ends: new Date(ends).toISOString(), expires: new Date(ends).toISOString()}});

/** The clock starts at `start`. `t` is the test: its mock clock is the only clock the server code sees. */
export function clock(t, start) {
  t.mock.timers.enable({apis: ['Date'], now: start});
  const sql = new DatabaseSync(':memory:'), queued = [], logs = [];
  for (const {tag} of read('../../drizzle/meta/_journal.json').entries) sql.exec(readFileSync(new URL(`../../drizzle/${tag}.sql`, import.meta.url), 'utf8'));
  // One batch at a time, whole, as D1 runs them.
  let last = Promise.resolve();
  const DB = {prepare(query) { let args = []; const statement = sql.prepare(query); return {query, bind(...a) { args = a; return this; }, runNow: () => ({meta: {changes: Number(statement.run(...args).changes)}}),
    async first() { return statement.get(...args) ?? null; }, async all() { return {results: statement.all(...args)}; }, async run() { return this.runNow(); }}; },
  batch(list) { return last = last.catch(() => {}).then(() => { sql.exec('BEGIN'); try { const out = list.map(q => q.runNow()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } }); }};
  const s = {
    sql, now: start, pushes: [], nwsReads: [],
    /** The forecast is built every half hour until it stops; null: it can't be read at all. */ built: undefined, readable: true,
    /** How far ahead the models reach, hours, and how old their run is. */ reach: 120, runAge: 6,
    wind: () => 5, sea: () => 2,
    /** Zone to its notices; a zone in `deaf` does not answer. */ alerts: {}, deaf: new Set(), pushStatus: 201,
  };
  const FEEDS = {async get(k) {
    const build = s.built ?? Math.floor(s.now / (30 * MINUTE)) * 30 * MINUTE, url = RAW + k;
    const value = url === region.daily_feed ? {} : !s.readable ? null : url === region.intelligence_feed ? intelligence(build) : k === 'conditions/latest.json' ? {completed_at: new Date(build).toISOString()} : null;
    return value && {json: async () => value};
  }};
  function intelligence(build) {
    const first = Math.floor(build / (24 * HOUR)) * 86400, time = Array.from({length: s.reach + 24}, (_, i) => first + i * 3600), run = Math.floor((build - s.runAge * HOUR) / HOUR) * 3600;
    const hourly = {time, visibility: time.map(() => 20000), weather_code: time.map(() => 0), wave_period: time.map(() => 9), wind_wave_height: time.map(() => .5), wind_direction_10m: time.map(() => 300),
      wave_height: time.map(e => s.sea(e * 1000)), ...Object.fromEntries(KNOTS.map((k, i) => [k, time.map(e => s.wind(e * 1000) + 2 * i)]))};
    const hourly_units = {time: 'unixtime', wind_speed_10m: 'kn', wind_gusts_10m: 'kn', wind_direction_10m: '°', visibility: 'm', weather_code: 'wmo code', wave_height: 'ft', wave_period: 's', wind_wave_height: 'ft'};
    const ids = ['gfs_global', 'ecmwf_ifs025', 'ncep_gfswave016', 'ecmwf_wam'], point = {hourly, hourly_units};
    return {region_id: region.id, completed_at: new Date(build).toISOString(), sources: Object.fromEntries(ids.map(id => ['model-' + id, {status: 'ok'}])),
      forecast: {requested_points: region.forecast_points.map(p => [p.id, p.latitude, p.longitude]), models: Object.fromEntries(ids.map(id => [id, {meta: {last_run_initialisation_time: run, data_end_time: time.at(-1)}, data: region.forecast_points.map(() => point)}]))}};
  }
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input.url ?? input);
    if (url.startsWith(PUSH)) { s.pushes.push({owner: url.slice(PUSH.length), at: s.now}); return new Response(null, {status: s.pushStatus}); }
    if (!url.startsWith('https://api.weather.gov/alerts/active?zone=')) return new Response('{}', {status: 503});
    const zones = new URL(url).searchParams.get('zone').split(',');
    s.nwsReads.push(...zones);
    if (zones.some(z => s.deaf.has(z))) return new Response('{}', {status: 503});
    return new Response(JSON.stringify({type: 'FeatureCollection', updated: new Date(s.now).toISOString(), features: zones.flatMap(z => s.alerts[z] ?? [])}),
      {headers: {'Content-Type': 'application/geo+json', Date: new Date(s.now).toUTCString()}});
  });
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...args) => logs.push(args.map(String).join(' ')));
  t.after(() => { useBucket({}); sql.close(); });
  const env = {...VAPID, DB, FEEDS, TRIP_QUEUE: {sendBatch: async list => { queued.push(...list.map(m => m.body)); }}};
  const set = now => { s.now = now; t.mock.timers.setTime(now); };
  return Object.assign(s, {env, queued, logs, set,
    /** A made-up person's trip, with one phone. */
    trip(owner, date, start_hour, end_hour, extra = {}) {
      const row = {id: 'trip-' + owner, owner, region: region.id, point: 'central', species: 'reef', date, start_hour, end_hour, wind_limit: 12, gust_limit: 18, sea_limit: 6, created_at: new Date(s.now).toISOString(), ...extra}, keys = Object.keys(row);
      sql.prepare(`INSERT INTO trips(${keys}) VALUES(${keys.map(() => '?')})`).run(...Object.values(row));
      s.phone(owner);
    },
    phone(owner) { sql.prepare('INSERT INTO subscriptions(id,owner,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?,?)').run('sub-' + owner, owner, PUSH + owner, p256dh, 'a'.repeat(22), new Date(s.now).toISOString()); },
    /** The queue's consumer on every waiting message. */
    async deliver(on = env) {
      const messages = queued.splice(0).map(body => ({body, attempts: 1, ack() {}, retry() { queued.push(body); }}));
      if (messages.length) await worker.queue({queue: 'skippercast-trip-checks', messages}, on);
    },
    /** One quarter hour: the cron at `now`, then its queue. */
    async tick(now = s.now) { set(now); await worker.scheduled({scheduledTime: now, cron: '*/15 * * * *'}, env, {waitUntil() {}}); await s.deliver(); },
    async run(until, each = () => {}) { for (let now = s.now; now <= until; now += TICK) { each(now); await s.tick(now); } },
    said: owner => sql.prepare('SELECT kind,message,status,created_at FROM alert_events WHERE owner=? ORDER BY created_at,rowid').all(owner).map(r => ({...r, at: Date.parse(r.created_at)})),
    stored: owner => JSON.parse(sql.prepare('SELECT last_assessment FROM trips WHERE owner=?').get(owner).last_assessment)});
}
