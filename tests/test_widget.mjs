// AGE-3645: the embeddable conditions widget (server/widget.ts, server/routes/widget.ts) and its picker (dist/widget.html).
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {planningWeather} from './_port_weather.mjs';
import {embedCode, creditOf, BOXES} from '../dist/widget-page.js';

const text = p => readFileSync(new URL(p, import.meta.url), 'utf8'), read = p => JSON.parse(text(p));
const ports = read('../catalog/home-ports.json').ports;
globalThis.REGIONS = Object.fromEntries([...new Set(ports.map(p => p.region))].map(id => [id, read(`../regions/${id}/region.json`)]));
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.BUILD_ID = '0123456789';
globalThis.SHELLS = {};
const {default: worker} = await import('../server/index.ts');
const {widgetDeps} = await import('../server/routes/widget.ts');
const {WIDGET_CSS, WIDGET_EXPIRES, WIDGET_MAX_AGE, WIDGET_RETRY, DISCLAIMER, timed} = await import('../server/widget.ts');
const {SECURITY_HEADERS} = await import('../server/security-headers.ts');

const ORIGIN = 'https://skippercast.com', HOUR = 3600000;
const now = Date.parse('2026-09-28T13:00:00Z');   // 6 am in Morro Bay
const get = (path, env = {}, headers = {}) => worker.fetch(new Request(ORIGIN + path, {headers}), {ASSETS: {fetch: async () => new Response('site', {status: 299})}, ...env});
/** Fresh synthetic weather with tide heights; `change` edits it before the request. */
function use(change = () => {}, at = now) {
  const w = planningWeather(now);
  w.sources.tides.data.predictions = [{time: new Date(now + HOUR).toISOString(), type: 'H', height_ft: 5.1}, {time: new Date(now + 7 * HOUR).toISOString(), type: 'L', height_ft: 0.4}];
  change(w);
  Object.assign(widgetDeps, {feeds: w.deps.feeds, clock: () => at});
}
/** What one copy does to itself after it is opened: the seconds until it reloads and until its cover appears. */
const timers = page => ({refresh: Number(page.match(/<meta http-equiv="refresh" content="(\d+)">/)[1]), cover: Number(page.match(/animation:expire 0s (\d+)s forwards/)[1])});
/** An in-memory edge cache for `run`; entries never expire on their own, so a test sees the copy the Worker was handed. */
async function withEdge(run) {
  const data = new Map();
  globalThis.caches = {default: {async match(k) { return data.get(k.url)?.clone(); }, async put(k, v) { data.set(k.url, v.clone()); }}};
  try { await run(data); } finally { delete globalThis.caches; }
}
const row = (page, label) => page.match(new RegExp(`<dt>${label}</dt><dd>(.*?)</dd></div>`))?.[1] ?? '';

test('a fresh widget shows each value with its time and source, the disclaimer and one followed credit', async () => {
  use();
  const response = await get('/widget/morro-bay'), page = await response.text();
  assert.equal(response.status, 200);
  assert.match(row(page, 'Wind'), /^4 kt.*Forecast for 6 AM, run 5 AM/);
  assert.match(row(page, 'Swell'), /^1\.0 ft at 10 s from W<.*Combined seas 1\.0 ft, higher of two models\. Forecast for 6 AM, run 5 AM/);
  assert.match(row(page, 'Next tides'), /^High 7:00 AM \(5\.1\u00a0ft\), Low 1:00 PM \(0\.4\u00a0ft\).*NOAA prediction, Port San Luis/);
  assert.match(row(page, 'Water'), /^59 °F.*Diablo Canyon \(46215\), 5:00 AM/);
  assert.match(page, /No marine alerts listed at 6:00 AM/);
  assert.ok(page.includes(DISCLAIMER));
  const credits = [...page.split('class="expired"')[0].matchAll(/<a class="credit"([^>]*)>([^<]+)</g)];
  assert.equal(credits.length, 1);
  assert.equal(credits[0][2], 'Conditions by SkipperCast');
  assert.doesNotMatch(credits[0][1], /nofollow|sponsored|ugc/);
  assert.doesNotMatch(page, /Old forecast run|class="gap"/);
  assert.doesNotMatch(page, /\bfree\b|\bbite\b|\bcatch\b|safe to/i);
});

test('next tides show both turns only when the station predictions are continuous through the pair', async t => {
  const second = 1000, hour = HOUR / second, week = 7 * 24 * hour;
  const {turns} = read('./fixtures/noaa-tide-gaps.json').weeks.find(w =>
    w.station === '9412110' && w.turns.some(([s], i, list) => i > 0 && s - list[i - 1][0] > 12 * hour));
  const i = turns.findIndex(([s], i) => i > 0 && s - turns[i - 1][0] > 12 * hour);
  const fade = turns.slice(i - 1, i + 1), beforeFade = fade[0][0] - hour;
  const at = now / second, high = h => [at + h * hour, 'H', 4.3], low = h => [at + h * hour, 'L', 0.7];
  for (const [name, clock, predictions, expected] of [
    ['listed fade at Port San Luis', beforeFade, fade, /^Low .*High .*NOAA prediction, Port San Luis/],
    ['the same gap one week later is unlisted', beforeFade + week, fade.map(([s, kind, feet]) => [s + week, kind, feet])],
    ['unlisted gap before the low', at, [low(-5), high(1), low(18)]],
    ['unlisted gap after the first low but before the high', at, [high(-5), low(1), high(18)]],
    ['15-hour wait before the first turn', at, [high(15), low(21)]],
    ['unlisted gap after the pair', at, [high(1), low(7), high(24)], /^High .*Low .*NOAA prediction, Port San Luis/],
    ['intact pair', at, [high(1), low(7)], /^High .*Low .*NOAA prediction, Port San Luis/],
    ['repeated high before the low', at, [high(1), high(7), low(13)]],
  ]) await t.test(name, async () => {
    const {sources, deps} = planningWeather(clock * second);
    assert.equal(sources.tides.data.station, '9412110');
    sources.tides.data.predictions = predictions.map(([s, type, height_ft]) => ({time: new Date(s * second).toISOString(), type, height_ft}));
    Object.assign(widgetDeps, deps);
    const response = await get('/widget/morro-bay');
    assert.equal(response.status, 200);
    const tide = row(await response.text(), 'Next tides');
    if (expected) assert.match(tide, expected);
    else assert.equal(tide, '<span class="gap">No current prediction</span>');
  });
});

test('stale data is labelled or withheld, never shown as current', async () => {
  const run = (w, hours) => { for (const m of Object.values(w.intel.forecast.models)) if (m?.meta) m.meta.last_run_initialisation_time = (now - hours * HOUR) / 1000; };
  const {FORECAST_AGE} = await import('../web/score.ts');
  use(w => run(w, FORECAST_AGE.holdHours + 1));
  let page = await (await get('/widget/morro-bay')).text();
  for (const label of ['Wind', 'Swell']) assert.match(row(page, label), /Old forecast run/, label);

  use(w => {
    run(w, FORECAST_AGE.dropHours + 1);
    w.sources['buoy-46215'].data.observations = [{time: new Date(now - 4 * HOUR).toISOString(), WTMP: 15}];
    w.sources.tides.data_retrieved_at = new Date(now - 40 * HOUR).toISOString();
    for (const zone of ['PZZ645', 'PZZ670']) w.sources['alerts-' + zone].checked_at = new Date(now - 48 * HOUR).toISOString();
  });
  page = await (await get('/widget/morro-bay')).text();
  assert.match(row(page, 'Wind'), /No current forecast/);
  assert.match(row(page, 'Swell'), /No current forecast/);
  assert.match(row(page, 'Next tides'), /No current prediction/);
  assert.match(row(page, 'Water'), /No recent reading/);
  assert.match(page, /Marine alerts could not be checked/);
  assert.doesNotMatch(page, /4 kt|1\.0 ft|59 °F|5\.1\u00a0ft/, 'no old value survives');
});

test('an active alert leads', async () => {
  use(w => { w.sources['alerts-PZZ645'].data.alerts = [{event: 'Gale Warning', onset: new Date(now - HOUR).toISOString(), ends: new Date(now + 12 * HOUR).toISOString(), expires: new Date(now + 6 * HOUR).toISOString()}]; });
  const page = await (await get('/widget/morro-bay')).text();
  assert.match(page, /<strong>Gale Warning<\/strong> in effect or expected/);
});

test('the widget reads a renewal for an expired bulletin and retains an unconfirmed caution', async () => {
  const at = hours => new Date(now + hours * HOUR).toISOString();
  const advisory = {event: 'Small Craft Advisory', onset: at(-6), ends: at(14), expires: at(-1)};
  const watch = {event: 'Gale Watch', onset: at(14), ends: at(32), expires: at(-1)};
  const storm = {event: 'Storm Warning', onset: at(20), ends: at(32)};
  use(w => { Object.assign(w.sources['alerts-PZZ645'], {checked_at: at(-3), data: {alerts: [advisory, watch]}}); });
  const daily = widgetDeps.feeds;
  const url645 = 'https://api.weather.gov/alerts/active?zone=PZZ645';
  const feature = (record, zone = 'PZZ645') => ({properties: {...record, status: 'Actual', messageType: 'Update',
    expires: at(6), geocode: {UGC: [zone]}}});
  const response = features => ({type: 'FeatureCollection', features});
  const renewed = response([null, ...[{...advisory, onset: at(-2)}, watch, storm].map(notice => feature({...notice, sent: at(-2)}))]);
  const requests = [];
  widgetDeps.feeds = async url => {
    if (!url.startsWith('https://api.weather.gov')) return daily(url);
    requests.push(url);
    return url === url645 ? renewed : response([]);
  };
  const page = await (await get('/widget/morro-bay')).text();
  assert.deepEqual(requests, [url645, url645.replace('645', '670')], 'each zone is read once');
  assert.match(page, /<strong>Small Craft Advisory<\/strong> in effect or expected/);
  assert.match(page, /<strong>Gale Watch<\/strong> from 8:00 PM/);
  assert.match(page, /<strong>Storm Warning<\/strong> from Tue 2:00 AM/);
  assert.doesNotMatch(page, /expired bulletin|now expired|No marine alerts listed/);

  // A list that goes on still shows what it names. It cannot clear the rest.
  widgetDeps.feeds = async url => url === url645 ? {...renewed, pagination: {next: 'another page'}} : daily(url);
  const partial = await (await get('/widget/morro-bay')).text();
  assert.match(partial, /<strong>Small Craft Advisory<\/strong> in effect or expected/);
  assert.match(partial, /<strong>Storm Warning<\/strong> from Tue 2:00 AM/);
  assert.doesNotMatch(partial, /No marine alerts listed/);

  for (const feed of [null, response([]), response([feature(advisory, 'PZZ670')])]) {
    widgetDeps.feeds = async url => url === url645 ? feed : daily(url);
    const fallback = await (await get('/widget/morro-bay')).text();
    assert.match(fallback, /Small Craft Advisory<\/strong> was in the last bulletin, now expired/);
    assert.match(fallback, /The expired bulletin listed <strong>Gale Watch/);
    assert.doesNotMatch(fallback, /No marine alerts listed/);
  }

  widgetDeps.feeds = async url => url === url645 ? response([feature({...advisory, onset: at(2), ends: at(18)})]) : daily(url);
  const later = await (await get('/widget/morro-bay')).text();
  assert.match(later, /<strong>Small Craft Advisory<\/strong> in effect or expected/);
  assert.match(later, /An earlier bulletin for <strong>Small Craft Advisory<\/strong> expired/);
});

test('a stalled bulletin read falls back to the known warning and an in-time renewal is displayed', {timeout: 7500}, async () => {
  const at = hours => new Date(now + hours * HOUR).toISOString();
  const alert = {event: 'Gale Warning', onset: at(-2), ends: at(4), expires: at(-1)};
  use(w => { w.sources['alerts-PZZ645'].data.alerts = [alert]; });
  const daily = widgetDeps.feeds, url645 = 'https://api.weather.gov/alerts/active?zone=PZZ645';
  const stalled = new Promise(() => {});
  widgetDeps.feeds = async url => url === url645 ? stalled : daily(url);
  const fallback = await (await get('/widget/morro-bay')).text();
  assert.match(fallback, /Gale Warning<\/strong> was in the last bulletin, now expired\. Check for an update/);
  assert.doesNotMatch(fallback, /No marine alerts listed/);

  const properties = {...alert, status: 'Actual', messageType: 'Update', expires: at(2), geocode: {UGC: ['PZZ645']}};
  widgetDeps.feeds = async url => url === url645
    ? new Promise(resolve => setTimeout(resolve, 10, {type: 'FeatureCollection', features: [{properties}]})) : daily(url);
  const renewed = await (await get('/widget/morro-bay')).text();
  assert.match(renewed, /Gale Warning<\/strong> in effect or expected/);
  assert.doesNotMatch(renewed, /now expired/);
});

test('“none listed” is never said while a later or lapsed alert is known', async () => {
  const at = hours => new Date(now + hours * HOUR).toISOString();
  const page = async alert => { use(w => { w.sources['alerts-PZZ645'].data.alerts = alert ? [alert] : []; }); return (await get('/widget/morro-bay')).text(); };
  // It is 6 am: today, tonight and tomorrow before dawn.
  for (const [from, said] of [[11, /<strong>Gale Warning<\/strong> in effect or expected/], [14, /<strong>Gale Warning<\/strong> from 8:00 PM/], [21, /<strong>Gale Warning<\/strong> from Tue 3:00 AM/]]) {
    const text = await page({event: 'Gale Warning', onset: at(from), ends: at(from + 8), expires: at(30)});
    assert.match(text, said);
    assert.doesNotMatch(text, /No marine alerts listed/, `starts in ${from} h`);
  }
  const lapsed = await page({event: 'Gale Warning', onset: at(-6), ends: at(6), expires: at(-0.5)});
  assert.match(lapsed, /<strong>Gale Warning<\/strong> was in the last bulletin, now expired\. Check for an update/);
  assert.doesNotMatch(lapsed, /No marine alerts listed/);
  const clear = await page(null);
  assert.match(clear, /No marine alerts listed at 6:00 AM/);
  for (const text of [lapsed, clear]) assert.match(text, /Beach and coastal flood alerts are separate/);
});

test('later warnings distinguish expired bulletins from current and renewed ones', async t => {
  const at = hours => new Date(now + hours * HOUR).toISOString();
  const gale = (start, expires, end = start + 8) => ({event: 'Gale Warning', onset: at(start), ends: at(end), expires: at(expires)});
  const stale = gale(14, -1), later = gale(14, 20), active = gale(-2, 5);
  const expired = 'The expired bulletin listed <strong>Gale Warning</strong> from 8:00 PM. Check for an update. ';
  const current = '<strong>Gale Warning</strong> from 8:00 PM. ';
  const running = '<strong>Gale Warning</strong> in effect or expected. ';
  for (const [name, first, second, copy] of [
    ['later expired', [stale], [], expired],
    ['later current', [later], [], current],
    ['active expired', [gale(-2, -1)], [], '<strong>Gale Warning</strong> was in the last bulletin, now expired. Check for an update. '],
    ['active in the other zone', [active], [stale], running + expired],
    ['quiet', [], [], 'No marine alerts listed at 6:00 AM. '],
    ['missing zone', [], null, 'Marine alerts could not be checked. '],
    ['same zone and interval renewed', [stale, later, gale(18, -1)], [active], running + expired.replace('8:00 PM', 'Tue 12:00 AM')],
    ['same zone and interval renewed without an active gale', [later, stale], [], current],
    ['same start but different end is not a renewal', [stale, gale(14, 20, 24)], [], expired + current],
    ['same interval in another zone is not a renewal', [stale], [later], expired + current],
  ]) await t.test(name, async () => {
    use(w => {
      w.sources['alerts-PZZ645'].data.alerts = first;
      if (second === null) delete w.sources['alerts-PZZ670'];
      else w.sources['alerts-PZZ670'].data.alerts = second;
    });
    const response = await get('/widget/morro-bay'), page = await response.text();
    assert.equal(response.status, 200);
    assert.equal(page.match(/<p class="alert(?: on)?">(.*?)<a /)?.[1], copy);
  });
});

test('a gale is named even when a smaller alert starts first or is already running', async () => {
  const at = hours => new Date(now + hours * HOUR).toISOString();
  const alert = (event, from, to) => ({event, onset: at(from), ends: at(to), expires: at(40)});
  const page = async (first, second = []) => { use(w => { w.sources['alerts-PZZ645'].data.alerts = first; w.sources['alerts-PZZ670'].data.alerts = second; }); return (await get('/widget/morro-bay')).text(); };
  const small = 'Small Craft Advisory', gale = 'Gale Warning', later = [alert(small, 14, 20), alert(gale, 21, 30)];
  const both = /<strong>Gale Warning<\/strong> from Tue 3:00 AM\. <strong>Small Craft Advisory<\/strong> from 8:00 PM\./;
  assert.match(await page(later), both);
  assert.match(await page([later[0]], [later[1]]), both, 'in two zones');
  const running = await page([alert(small, -1, 8)], later);
  assert.match(running, /<strong>Small Craft Advisory<\/strong> in effect or expected\. <strong>Gale Warning<\/strong> from Tue 3:00 AM\./);
  assert.equal(running.match(/Small Craft Advisory/g).length, 1, 'each alert is named once');
  assert.match(await page([alert(gale, 26, 30)], [alert(gale, 21, 30)]), /<strong>Gale Warning<\/strong> from Tue 3:00 AM\. </, 'its first start');
});

test('swell needs its period', async () => {
  use(w => { w.wave.hourly.swell_wave_period = w.wave.hourly.time.map(() => null); });
  assert.match(row(await (await get('/widget/morro-bay')).text(), 'Swell'), /^<span class="gap">No current forecast/);
});

test('no region’s widget gives a ride verdict: conditions and alerts only', async () => {
  use(w => { w.sources['alerts-PZZ645'].data.alerts = [{event: 'Gale Warning', onset: new Date(now - HOUR).toISOString(), ends: new Date(now + 12 * HOUR).toISOString(), expires: new Date(now + 6 * HOUR).toISOString()}]; });
  for (const {id} of ports) {
    const page = await (await get(`/widget/${id}`)).text();
    assert.deepEqual([...page.matchAll(/<dt>(.*?)<\/dt>/g)].map(m => m[1]), ['Wind', 'Swell', 'Next tides', 'Water'], id);
    assert.match(page, /\.wide dl\{display:grid;grid-template-columns:repeat\(4,1fr\)/, 'one column for each row, none empty');
    assert.doesNotMatch(page.replace(/<style>[\s\S]*?<\/style>/, ''), /boat ride|easier|calmer|rough|bumpy|\bnice\b|good day/i, id);
    assert.match(page, /<p class="alert[^"]*">.*NWS marine forecast/s, id);
    assert.match(page, /Beach and coastal flood alerts are separate/, id);
    if (id === 'morro-bay') assert.match(page, /<strong>Gale Warning<\/strong> in effect or expected/);
  }
});

// What the port page says for the two hours around now, in whole feet.
const MORRO = REGIONS['morro-bay'];
async function pageSeas(w, at) {
  const {portWeather} = await import('../server/advisor/pages/port-weather.ts');
  const {remaining: [block]} = await portWeather(MORRO, 'morro-bay', '2026-09-28', at, {feeds: w.deps.feeds, clock: () => at});
  return block.day && block.day.seas_ft;
}
test('combined seas are the higher wave model, the same choice as the port page', async () => {
  const point = w => w.intel.forecast.requested_points.findIndex(([id]) => id === 'central'), wam = w => w.intel.forecast.models.ecmwf_wam.data[point(w)].hourly.wave_height;
  // The Santa Barbara case of 22 December: 2.7 ft in one model and 8.6 ft in the other, under a 1 ft swell.
  const cases = [
    ['rough in the second model', w => { w.wave.hourly.wave_height.fill(2.7); wam(w).fill(8.6); }, /Combined seas 8\.6 ft, higher of two models: ECMWF, run 5 AM\. NOAA forecast for 6 AM, run 5 AM/, [9, 9]],
    ['rough in the first model', w => { w.wave.hourly.wave_height.fill(10.6); wam(w).fill(2.7); }, /Combined seas 10\.6 ft, higher of two models\./, [11, 11]],
    ['no second model', w => { w.wave.hourly.wave_height.fill(2.7); w.intel.forecast.models.ecmwf_wam = {error: 'down'}; }, /Combined seas 2\.7 ft, from one model only\./, [3, 3]],
    ['a second model with a hole at this hour', w => { w.wave.hourly.wave_height.fill(2.7); wam(w).fill(null); }, /Combined seas 2\.7 ft, from one model only\./, [3, 3]],
    ['an old second model still counts: it can only add height', w => { w.wave.hourly.wave_height.fill(2.7); wam(w).fill(8.6); w.intel.forecast.models.ecmwf_wam.meta.last_run_initialisation_time = now / 1000 - 40 * 3600; },
      /<small class="old">Seas: ECMWF, old run Sat 2 PM<\/small><small>Combined seas 8\.6 ft, higher of two models\. NOAA forecast for 6 AM, run 5 AM/, [9, 9]],
    ['an old second model that reads lower', w => { w.wave.hourly.wave_height.fill(8.6); wam(w).fill(2.7); w.intel.forecast.models.ecmwf_wam.meta.last_run_initialisation_time = now / 1000 - 40 * 3600; }, /Combined seas 8\.6 ft, higher of two models, the other from an old run\. Forecast for 6 AM, run 5 AM/, [9, 9]],
    ['a negative second model height', w => { w.wave.hourly.wave_height.fill(2.7); wam(w).fill(-3); }, /Combined seas 2\.7 ft, from one model only\./, [3, 3]],
    ['no first model height', w => { w.wave.hourly.wave_height.fill(null); wam(w).fill(8.6); }, /No combined seas reading\./, null],
    ['a negative first model height', w => { w.wave.hourly.wave_height.fill(-1); wam(w).fill(8.6); }, /No combined seas reading\./, null],
  ];
  for (const [name, change, said, page] of cases) {
    let w; use(x => { w = x; change(x); });
    const swell = row(await (await get('/widget/morro-bay')).text(), 'Swell');
    assert.match(swell, /^1\.0 ft at 10 s/, name); assert.match(swell, said, name);
    const range = await pageSeas(w, now), feet = Number(swell.match(/Combined seas ([\d.]+) ft/)?.[1]);
    if (page === null) { assert.equal(range, null, name); assert.doesNotMatch(swell, /8\.6|-1/, name); }
    else { assert.deepEqual(range, page, name); assert.equal(Math.round(feet), page[0], `${name}: the page's whole feet`); }
  }
});

test('rough seas still show when the swell reading is missing, and expired runs show no height', async () => {
  use(w => { w.wave.hourly.swell_wave_period.fill(null); w.wave.hourly.wave_height.fill(10.6); });
  assert.match(row(await (await get('/widget/morro-bay')).text(), 'Swell'), /^<span class="gap">No current forecast<\/span><small>Combined seas 10\.6 ft/);
  const {FORECAST_AGE} = await import('../web/score.ts');
  const ran = hours => use(w => { w.wave.hourly.wave_height.fill(10.6); w.wave.hourly.swell_wave_period.fill(null);
    for (const m of Object.values(w.intel.forecast.models)) if (m?.meta) m.meta.last_run_initialisation_time = (now - hours * HOUR) / 1000; });
  ran(FORECAST_AGE.holdHours + 1);
  assert.match(row(await (await get('/widget/morro-bay')).text(), 'Swell'), /Old forecast run.*Combined seas 10\.6 ft/, 'a held height is marked');
  ran(FORECAST_AGE.dropHours + 1);
  assert.doesNotMatch(await (await get('/widget/morro-bay')).text(), /10\.6|[Cc]ombined seas/);
});

test('an old ECMWF run is named also with no swell reading, from the minute it passes its limit', async () => {
  const {FORECAST_AGE} = await import('../web/score.ts');
  const page = async (hours, at = now, change = () => {}) => { use(w => { w.wave.hourly.wave_height.fill(2.7); w.intel.forecast.models.ecmwf_wam.data.forEach(p => p?.hourly.wave_height.fill(8.6));
    w.intel.forecast.models.ecmwf_wam.meta.last_run_initialisation_time = (now - hours * HOUR) / 1000; change(w); }, at); return (await get('/widget/morro-bay')).text(); };
  const limit = FORECAST_AGE.holdHours - 0.25, fresh = await page(limit), old = /Seas: ECMWF, old run/;
  assert.doesNotMatch(fresh, old); assert.equal(timers(fresh).cover, 900, 'the open copy is covered when the run turns old');
  assert.match(row(await page(limit, now + HOUR / 4), 'Swell'), old);
  assert.match(row(await page(40, now, w => w.wave.hourly.swell_wave_period.fill(null)), 'Swell'), /No current forecast<\/span><small class="old">Seas: ECMWF, old run Sat 2 PM<\/small><small>Combined seas 8\.6 ft/);
  // Both runs old: both are said, and the ECMWF run has its own time.
  const both = row(await page(40, now, w => { for (const id of ['gfs_global', 'ncep_gfswave016']) w.intel.forecast.models[id].meta.last_run_initialisation_time = (now - (FORECAST_AGE.holdHours + 1) * HOUR) / 1000; }), 'Swell');
  assert.match(both, /<small class="old">Old forecast run\. Seas: ECMWF, old run Sat 2 PM</);
});

test('a missing, repeated or shuffled hour never lends the widget another hour’s height', async () => {
  const seas = async change => { use(w => { const h = w.wave.hourly; h.wave_height.forEach((_, i) => { h.wave_height[i] = i ? 2 : 12; }); change(h, w); }); return row(await (await get('/widget/morro-bay')).text(), 'Swell'); };
  const each = (h, edit) => Object.values(h).forEach(edit);
  assert.match(await seas(() => {}), /Combined seas 12\.0 ft/);
  assert.match(await seas(h => each(h, v => v.reverse())), /Combined seas 12\.0 ft/, 'out of order');
  assert.match(await seas((_, w) => each(w.air.hourly, v => v.shift())), /Combined seas 12\.0 ft/, 'the GFS hour is missing');
  for (const [name, edit] of [['missing', v => v.shift()], ['repeated', v => v.unshift(v[0])]]) assert.doesNotMatch(await seas(h => each(h, edit)), /Combined seas \d/, name);
});

test('around midnight Pacific the seas are those of the hour named, on both sides', async () => {
  const at = Date.parse('2026-09-29T07:00:00Z');   // Tuesday 0:00 in Morro Bay
  const seas = async time => {
    use(w => { w.wave.hourly.time.forEach((t, i) => { w.wave.hourly.wave_height[i] = t * 1000 < at ? 3 : 9; });
      for (const m of Object.values(w.intel.forecast.models)) if (m?.meta) m.meta.last_run_initialisation_time = (at - 3 * HOUR) / 1000; }, time);
    const page = await (await get('/widget/morro-bay')).text();
    return {said: row(page, 'Swell').match(/Combined seas ([\d.]+) ft.*Forecast for (\d+ [AP]M)/).slice(1), day: page.match(/Updated (\w+, \w+ \d+)/)[1], ...timers(page)};
  };
  const before = await seas(at - 30_000), after = await seas(at + 1000);
  assert.deepEqual([before.said, before.day], [['3.0', '11 PM'], 'Mon, Sep 28']);
  assert.ok(before.cover <= 30, 'the old hour is covered by midnight');
  assert.deepEqual([after.said, after.day], [['9.0', '12 AM'], 'Tue, Sep 29']);
});

test('every place answers while all feeds are down, with gaps only', async () => {
  Object.assign(widgetDeps, {clock: () => now, feeds: async () => { throw Error('down'); }});
  for (const {id} of ports) {
    const response = await get(`/widget/${id}`), page = await response.text();
    assert.equal(response.status, 200, id);
    assert.equal(page.match(/class="gap"/g).length, 4, id);
    assert.doesNotMatch(page, /[Cc]ombined seas/, id);
  }
});

test('only the widget may be framed, under a policy that allows no script or other host', async () => {
  use();
  for (const path of ['/widget/morro-bay', '/widget/nowhere']) {
    const response = await get(path), csp = response.headers.get('Content-Security-Policy'), page = await response.text();
    assert.equal(response.headers.get('X-Frame-Options'), null, path);
    assert.match(csp, /^default-src 'none'; style-src 'sha256-[^']+'; base-uri 'none'; form-action 'none'; frame-ancestors \*$/);
    assert.ok(csp.includes(createHash('sha256').update(page.match(/<style>([\s\S]*?)<\/style>/)[1]).digest('base64')), 'the sheet matches its hash');
    assert.equal(response.headers.get('Strict-Transport-Security'), SECURITY_HEADERS['Strict-Transport-Security']);
    assert.equal(response.headers.get('Set-Cookie'), null);
    assert.doesNotMatch(page, /<script|<img|<link|\bsrc=|@import|url\(|\sstyle=/, 'one self-contained document');
    assert.ok(Buffer.byteLength(page) < 30_000, `${path}: ${Buffer.byteLength(page)} bytes`);
  }
  for (const path of ['/widget', '/widget/', '/widget/morro-bay/x', '/', '/map', '/api/health']) {
    const response = await get(path);
    assert.equal(response.headers.get('X-Frame-Options'), 'DENY', path);
    assert.equal(response.headers.get('Content-Security-Policy'), SECURITY_HEADERS['Content-Security-Policy'], path);
  }
  assert.equal((await get('/widget/nowhere')).status, 404);
});

test('one read fills every look in the edge cache, and no browser keeps a copy', async () => {
  await withEdge(async data => {
    use();
    let reads = 0; const feeds = widgetDeps.feeds; widgetDeps.feeds = url => { reads++; return feeds(url); };
    const first = await get('/widget/morro-bay', {}, {Cookie: 'sc_session=x'});
    // Reopened from a browser's own store, a copy would start its countdown again.
    assert.equal(first.headers.get('Cache-Control'), 'no-store');
    const once = reads;
    assert.ok(once <= 5, `${once} reads: three feeds and NWS for two zones`);
    for (const size of ['compact', 'wide']) for (const theme of ['auto', 'light', 'dark']) {
      const hit = await get(`/widget/morro-bay?size=${size}&theme=${theme}&utm=x`);
      assert.equal(hit.headers.get('X-SC-Cache'), 'hit');
      assert.equal(hit.headers.get('Cache-Control'), 'no-store');
      assert.equal(hit.headers.get('X-Widget-Deadline'), null, 'an internal header');
      assert.match(await hit.text(), new RegExp(`class="${theme} ${size}"`));
    }
    assert.equal(reads, once);
    assert.deepEqual([...new Set([...data.values()].map(r => r.headers.get('Cache-Control')))], [`public, max-age=${WIDGET_MAX_AGE}`], 'the edge copies');
    data.clear();
    use(() => {}, now + HOUR - 60_000);
    await get('/widget/morro-bay');
    assert.equal([...data.values()][0].headers.get('Cache-Control'), 'public, max-age=60', 'an edge copy stops at the forecast hour');
  });
});

test('an open copy covers itself at its own data deadline, then reloads', async () => {
  const alert = (from, to, expires) => ({event: 'Gale Warning', onset: new Date(now + from * 1000).toISOString(), ends: new Date(now + to * 1000).toISOString(), expires: new Date(now + expires * 1000).toISOString()});
  const cases = [
    ['the forecast hour', 3540, () => {}, 60],
    ['a high tide', 0, w => { w.sources.tides.data.predictions[0].time = new Date(now + 90_000).toISOString(); }, 90],
    ['an alert that starts', 0, w => { w.sources['alerts-PZZ645'].data.alerts = [alert(45, 7200, 7200)]; }, 45],
    ['an alert that ends', 0, w => { w.sources['alerts-PZZ645'].data.alerts = [alert(-60, 120, 7200)]; }, 120],
    ['a bulletin that expires', 0, w => { w.sources['alerts-PZZ645'].data.alerts = [alert(-60, 7200, 30)]; }, 30],
  ];
  for (const [name, opened, change, left] of cases) await withEdge(async () => {
    use(change, now + opened * 1000);
    const first = await (await get('/widget/morro-bay')).text();
    assert.deepEqual(timers(first), {cover: left, refresh: left + 1}, name);
    // The same edge copy, opened later by someone else, counts down to the same moment in every look.
    const later = left - 10;
    widgetDeps.clock = () => now + (opened + later) * 1000;
    for (const query of ['', '?size=wide&theme=dark']) {
      const hit = await get('/widget/morro-bay' + query), page = await hit.text();
      assert.equal(hit.headers.get('X-SC-Cache'), 'hit');
      assert.deepEqual(timers(page), {cover: 10, refresh: 11}, `${name}, from the edge ${query}`);
      assert.ok(hit.headers.get('Content-Security-Policy').includes(createHash('sha256').update(page.match(/<style>([\s\S]*?)<\/style>/)[1]).digest('base64')), 'the policy names the sheet this copy carries');
    }
  });
});

test('across the hour an open copy shows either current data or the notice', async () => {
  use(() => {}, now + 3570_000);   // 6:59:30
  const before = await (await get('/widget/morro-bay')).text(), {cover, refresh} = timers(before);
  assert.match(row(before, 'Wind'), /Forecast for 6 AM/);
  assert.match(row(before, 'Next tides'), /High 7:00 AM/);
  assert.ok(cover <= 30 && refresh > cover, 'covered by 7:00, and reloaded after it');
  widgetDeps.clock = () => now + (3570 + refresh) * 1000;
  const after = await (await get('/widget/morro-bay')).text();
  assert.match(row(after, 'Wind'), /Forecast for 7 AM/);
  assert.doesNotMatch(row(after, 'Next tides'), /High 7:00 AM/);
});

test('with no deadline near, an open copy reloads every five minutes and is covered after fifteen', async () => {
  use();
  const response = await get('/widget/morro-bay'), page = await response.text();
  assert.deepEqual(timers(page), {refresh: WIDGET_MAX_AGE, cover: WIDGET_EXPIRES});
  assert.ok(WIDGET_EXPIRES > WIDGET_MAX_AGE);
  assert.match(page, /class="expired">This copy is out of date/);
  // A deadline that has passed, or cannot be read, covers the copy at once and never reloads in a tight loop.
  for (const left of [0, -5000, NaN]) assert.deepEqual(timers(timed(page, left).body), {cover: 0, refresh: WIDGET_RETRY}, String(left));
  assert.deepEqual(timers(timed(page, 400).body), {cover: 0, refresh: 1});
  // A page without conditions has nothing to go out of date.
  assert.deepEqual(timers(await (await get('/widget/nowhere')).text()), {refresh: WIDGET_MAX_AGE, cover: WIDGET_EXPIRES});
});

test('the credit goes to the port page while it is public, else to the map', async () => {
  use();
  const link = async env => (await (await get('/widget/morro-bay', env)).text()).match(/class="credit" href="([^"]+)"/)[1];
  assert.equal(await link({PUBLIC_PAGES_ENABLED: 'true'}), `${ORIGIN}/ports/morro-bay`);
  assert.match(await link({}), /^https:\/\/skippercast\.com\/map\?region=morro-bay&amp;port=morro-bay&amp;view=/);
});

test('the widget uses the site’s own colours', () => {
  const [dark, light] = text('../web/tokens.css').split('\n:root[data-theme="light"] {');
  const sheets = {dark: WIDGET_CSS.match(/:root\{([^}]+)\}/)[1], light: WIDGET_CSS.match(/\n\.light\{([^}]+)\}/)[1]};
  for (const [name, source] of [['dark', dark], ['light', light]]) for (const [, token, value] of sheets[name].matchAll(/(--[a-z]+):(#[0-9a-f]{6})/g))
    assert.equal(source.match(new RegExp(`\\n  ${token}: (#[0-9a-f]+);`))[1], value, `${name} ${token}`);
});

test('the picker lists every port and starts with working code', () => {
  const html = text('../dist/widget.html');
  const options = [...html.matchAll(/<option value="([^"]+)" data-region="([^"]+)"(?: selected)?>([^<]+)</g)].map(m => m.slice(1));
  assert.deepEqual(options, ports.map(p => [p.id, p.region, p.name]));
  const shown = html.match(/<textarea[^>]*>([^<]*(?:&lt;[^<]*)*)<\/textarea>/)[1].replaceAll('&lt;', '<').replaceAll('&amp;', '&');
  assert.equal(shown, embedCode({place: 'morro-bay', name: 'Morro Bay', link: `${ORIGIN}/map?region=morro-bay&port=morro-bay`}));
});

test('the copied code escapes its values and links only to SkipperCast', () => {
  const code = embedCode({place: 'x', name: 'A "B" <i>', size: 'wide', theme: 'dark', link: `${ORIGIN}/ports/x`});
  assert.ok(code.includes('title="A &quot;B&quot; &lt;i&gt; conditions') && code.includes(BOXES.wide.style) && !code.includes('<script') && !code.includes('\n'));
  assert.doesNotMatch(code, /nofollow/);
  const frame = href => ({contentDocument: {querySelector: () => ({href})}});
  assert.equal(creditOf(frame(`${ORIGIN}/ports/x`), 'map'), `${ORIGIN}/ports/x`);
  for (const bad of [`${ORIGIN}/`, 'https://other.example/', undefined]) assert.equal(creditOf(frame(bad), 'map'), 'map');
  assert.equal(creditOf({get contentDocument() { throw Error('blocked'); }}, 'map'), 'map');
});

test('the host fixture embeds three widgets with the picker’s own code', () => {
  const host = text('./fixtures/widget-host.html');
  assert.equal(host.match(/<iframe /g).length, 3);
  for (const [place, size, theme] of [['morro-bay', 'wide', 'auto'], ['san-diego', 'compact', 'light'], ['monterey', 'compact', 'dark']])
    assert.ok(host.includes(embedCode({place, size, theme, name: ports.find(p => p.id === place).name, link: `${ORIGIN}/ports/${place}`})), place);
});
