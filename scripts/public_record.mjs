#!/usr/bin/env node
// Keep the public record (docs/public-record.md): from 6 pm to 6 am Pacific the call for the coming morning, from 3 pm what the buoys
// read and whether an advisory came after the call. Does whatever is due and not yet there, so a run that starts late, or twice,
// changes nothing that is written. scripts/publish_public_record.mjs runs it for the job and publishes.
//   node scripts/public_record.mjs --archive <folder> --from 2027-01-22
// Writes only under <folder>: calls/<date>.json and outcomes/<date>.json once each, late/<date>.json for a call that can't be shown to
// have been in time, and summary.json, which is made from them.
import {appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {answer} from '../server/model-api.js';
import {MODELS, ZONES, iso, makeCall, makeOutcome, morningDue, morningHours, pacific, secondLook, shift, stationRows, summarize} from '../server/public-record.ts';

const TILES = 'https://raw.githubusercontent.com/Grahammmm/skippercast/forecasts';
const ALERTS = 'https://api.weather.gov/alerts/active/zone/', ALERT_ARCHIVE = 'https://api.weather.gov/alerts?zone=';
const NDBC = 'https://www.ndbc.noaa.gov/data/realtime2/';
const HOUR = 3600;
// NWS's archive holds seven days and answers an older date with an empty list, not an error. Five leave room for the messages before the morning.
const ALERT_DAYS = 5;
/** The last ten minutes before 6 am are left to GitHub: from 5:50 on no call is written and no push of one starts. */
export const AHEAD = 600;
export const KINDS = ['calls', 'outcomes', 'late'];
const AGENT = {'User-Agent': 'SkipperCast-public-record (+https://github.com/Grahammmm/skippercast)'};

async function fetchBody(url) {
  const response = await fetch(url, {headers: AGENT, signal: AbortSignal.timeout(30000)});
  if (!response.ok) throw Error('HTTP ' + response.status);
  return url.endsWith('.txt') ? response.text() : response.json();
}
/** Try again after a short wait: one failed read leaves the whole morning without a call. */
async function patiently(read, waits) {
  for (let i = 0; ; i++) try { return await read(); } catch (error) {
    if (i >= waits.length) throw error;
    await new Promise(done => setTimeout(done, waits[i] * 1000));
  }
}
const reason = error => String(error?.message ?? error).split('\n')[0].slice(0, 120);

/** One model at its point, from the tiles the site itself uses. */
async function readModel({id, kind, latitude, longitude}, get, now) {
  const key = `${Math.floor(latitude)}_${Math.floor(longitude)}`;
  const [manifest, tile] = await Promise.all([get(`${TILES}/${id}/manifest.json`), get(`${TILES}/${id}/tiles/${key}.json`)]);
  // Two files, and a new run can be published between them.
  if (!Number.isFinite(manifest?.cycle) || tile?.cycle !== manifest.cycle) throw Error('manifest and tile are from different runs');
  const names = kind === 'marine' ? {sea: 'wave_height'} : {wind: 'wind_speed_10m', gust: 'wind_gusts_10m'};
  const query = new URLSearchParams({latitude, longitude, models: id, hourly: Object.values(names).join(','), forecast_days: 3, timeformat: 'unixtime', cell_selection: 'sea', ...(kind === 'marine' ? {length_unit: 'imperial'} : {wind_speed_unit: 'kn'})});
  const {hourly, hourly_units: units} = await answer(kind, query, {manifest: async () => manifest, tile: async () => tile}, Math.floor(now));
  if (Object.values(names).some(name => units[name] !== (kind === 'marine' ? 'ft' : 'kn'))) throw Error('forecast units changed');
  return {model: id, run: manifest.cycle, ready: Date.parse(manifest.built_at) / 1000, time: hourly.time, ...Object.fromEntries(Object.entries(names).map(([k, name]) => [k, hourly[name]]))};
}
async function readZone(zone, get) {
  const feed = await get(ALERTS + zone);
  if (feed?.type !== 'FeatureCollection' || !Array.isArray(feed.features) || feed.pagination?.next) throw Error('NWS answer not recognized');
  return feed.features.map(f => f?.properties ?? null);
}

/** Every message about a zone in the last seven days, also those that were replaced or cancelled. The list comes in pages. */
async function readArchive(zone, get) {
  const messages = [];
  for (let url = ALERT_ARCHIVE + zone, page = 0; url; page++) {
    const feed = await get(url), next = feed?.pagination?.next ?? null;
    if (feed?.type !== 'FeatureCollection' || !Array.isArray(feed.features) || next !== null && !String(next).startsWith('https://api.weather.gov/alerts?') || page > 20) throw Error('NWS archive not recognized');
    messages.push(...feed.features.map(f => f?.properties ?? null));
    url = next;
  }
  return messages;
}

const load = (archive, kind) => existsSync(join(archive, kind)) ? readdirSync(join(archive, kind)).filter(name => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort().map(name => JSON.parse(readFileSync(join(archive, kind, name), 'utf8'))) : [];
/** The calls that count. One that is marked late is no call. */
const callsIn = archive => { const late = new Set(load(archive, 'late').map(l => l.date)); return load(archive, 'calls').filter(c => !late.has(c.date)); };
/** Is summary.json what the day files beside it give for the time it names? One that was changed by hand is not. */
export function summaryHolds(archive, from, now) {
  try {
    const saved = JSON.parse(readFileSync(join(archive, 'summary.json'), 'utf8')), at = Date.parse(saved.made_at) / 1000;
    return at <= now && JSON.stringify(saved) === JSON.stringify(summarize(from, at, callsIn(archive), load(archive, 'outcomes')));
  } catch { return false; }
}

/** `now` gives unix seconds, `get` the body of an address (text for .txt, otherwise JSON). `unseen` holds the mornings whose call nobody
 * saw on GitHub before 6 am. Returns whether the folder changed. */
export async function run({archive, from, unseen = [], now = () => Date.now() / 1000, get = fetchBody, waits = [10, 30, 60], log = console.log}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from ?? '') || shift(from, 0) !== from) throw Error('--from needs the first morning, as 2027-01-22');
  const path = (kind, date) => join(archive, kind, date + '.json');
  for (const kind of KINDS) mkdirSync(join(archive, kind), {recursive: true});
  // 'wx' refuses a file that exists, so a day that is written stays as it is.
  const write = (kind, file) => { writeFileSync(path(kind, file.date), JSON.stringify(file) + '\n', {flag: 'wx'}); log(`Wrote ${kind}/${file.date}.json`); };
  const target = join(archive, 'summary.json'), wrong = (existsSync(target) || load(archive, 'calls').length > 0) && !summaryHolds(archive, from, now());
  if (wrong) log('::warning title=Public record::summary.json was not what the saved files give. It is made again from them.');
  let changed = false;
  for (const date of unseen) { write('late', {schema_version: 1, date, found_at: iso(now())}); changed = true; }

  const morning = morningDue(now());
  if (morning && morning >= from && !existsSync(path('calls', morning))) {
    const models = await Promise.all(MODELS.map(m => patiently(() => readModel(m, get, now()), waits).catch(error => ({model: m.id, failed: reason(error)}))));
    const zones = await Promise.all(ZONES.map(zone => patiently(() => readZone(zone, get), waits).then(alerts => ({zone, read_at: now(), alerts}), error => ({zone, read_at: now(), alerts: null, failed: reason(error)}))));
    const written = now();
    if (written >= morningHours(morning)[0] - AHEAD) log(`No call: late. The morning of ${morning} begins before a call could be published.`);
    else { write('calls', makeCall(morning, written, models, zones)); changed = true; }
  }

  const calls = new Map(callsIn(archive).map(c => [c.date, c])), today = pacific(now()).date, due = [];
  // From the first morning on, however long ago: one the buoy files no longer reach back to is written as missing, not left waiting.
  for (let date = [from, ...calls.keys()].sort()[0]; date <= today; date = shift(date, 1)) if (now() >= morningHours(date).at(-1) + 2 * HOUR && !existsSync(path('outcomes', date))) due.push(date);
  if (due.length) {
    try {
      const recent = date => now() < morningHours(date)[0] + ALERT_DAYS * 24 * HOUR, unread = failed => ZONES.map(zone => ({zone, read_at: now(), alerts: null, failed}));
      const zones = due.some(date => recent(date) && calls.has(date)) ? await Promise.all(ZONES.map(zone => patiently(() => readArchive(zone, get), waits).then(alerts => ({zone, read_at: now(), alerts}), error => ({zone, read_at: now(), alerts: null, failed: reason(error)})))) : unread('not needed');
      const [wind, sea] = await Promise.all(['46011', '46215'].map(id => patiently(async () => stationRows(await get(`${NDBC}${id}.txt`), id), waits)));
      for (const date of due) {
        const file = makeOutcome(date, now(), {'46011': wind, '46215': sea}, calls.get(date) ?? null, recent(date) ? zones : unread(`${ALERT_DAYS} days have passed`));
        // Readings can arrive late, and this file is written once. A morning with a gap waits a day before it is called missing.
        if (!file.complete && now() < morningHours(date).at(-1) + 24 * HOUR) { log(`${date}: readings missing (${JSON.stringify(file.missing_minutes)} minutes); reading again until tomorrow.`); continue; }
        if (secondLook(file) === 'unread' && recent(date)) { log(`::warning title=Public record::${date}: the alerts could not be read again; not scored until they are.`); continue; }
        write('outcomes', file); changed = true;
      }
    } catch (error) { log(`::warning title=Public record::The buoys could not be read (${reason(error)}). The next run tries again.`); }
  }

  const summary = summarize(from, now(), [...calls.values()], load(archive, 'outcomes'));
  const same = (a, b) => JSON.stringify({...a, made_at: ''}) === JSON.stringify({...b, made_at: ''});
  if (wrong || (!existsSync(target) ? calls.size > 0 : !same(JSON.parse(readFileSync(target, 'utf8')), summary))) { writeFileSync(target, JSON.stringify(summary) + '\n'); changed = true; }
  log(changed ? `The record holds ${calls.size} calls at ${iso(now())}.` : 'Nothing is due.');
  return changed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {values} = parseArgs({options: {archive: {type: 'string'}, from: {type: 'string'}}});
  if (!values.archive) throw Error('--archive needs a folder');
  const changed = await run(values);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
}
