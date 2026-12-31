// AGE-5688: each score says why it is what it is, from its own readings. Comfort comes first, and the rules sit behind "How scores work".
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope} = original;
let dist, root, edition, places, guide, day, why, views, ui, spanish, styleGuide;
const files = id => edition.staticFiles.filter(f => f.startsWith(id + '.') && f.endsWith('.js'));
const open = name => import(pathToFileURL(join(root, name)));
const load = id => open(files(id).at(-1));
const named = (app, id) => app.match(new RegExp(`\\b${id}\\.[0-9a-f]{16}\\.js`))?.[0];
/** The app served before the one that first loads the reasons, and that one. Later editions may follow. */
async function around() {
  const apps = await Promise.all(files('app').map(f => readFile(join(root, f), 'utf8'))), first = apps.findIndex(app => named(app, 'reasons'));
  return [apps[first - 1], apps[first]];
}
before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'guest-why-'));
  root = join(dist, 'client', scope);
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), join(dist, 'server/edition.mjs'));
  await cp(new URL('client' + scope, kit), root, {recursive: true,
    filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  edition = (await import(pathToFileURL(join(dist, 'server/edition.mjs')))).default;
  [day, why, views, ui, spanish, styleGuide] = await Promise.all(['day', 'reasons', 'views', 'ui', 'spanish', 'conditions'].map(load));
  [places, guide] = await Promise.all(['places', 'guide'].map(async id => JSON.parse(await readFile(new URL('client' + scope + 'data/' + id + '.json', kit), 'utf8'))));
  guide.species = (await load('places')).tripCatalog(guide.species, true);
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

const HOUR = 3600, DATE = '2026-12-23', text = html => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
/** One row: [time, wind, gust, wind direction, seas, sea period, swell, swell period, visibility], as the forecast file holds it. */
const row = (v = {}) => { const {wind = 4, gust = 6, from = 45, seas = 2, period = 9, swell = 1, swellPeriod = 9, vis = 20000} = v; return [wind, gust, from, seas, period, swell, swellPeriod, vis]; };
/** Boat trip from Morro Bay, 7 to 10 am PT, read by the app's own caller. `hours` gives the three rows, `models` 'both' or 'NOAA'. */
function trip(hours = [{}, {}, {}], {models = 'both', waves = 300, alerts = [], mode = 'Boat', target = 'reef-fish', checked, change = () => {}, ...extra} = {}) {
  const place = places.ports.find(p => p.id === 'morro-bay'), area = places.areas.find(a => a.region === place.region);
  const start = day.windowStart(DATE, 7), now = extra.now ?? start - 14 * HOUR, rows = hours.map((v, i) => v && [start + i * HOUR, ...row(v)]).filter(Boolean);
  // The file dates the peak gust of an hour at its end. One more row ends the last hour, and holds nothing else.
  const saved = [...rows, [start + hours.length * HOUR, ...Array(8).fill(null)]].map(r => r.with(2, rows.find(h => h[0] === r[0] - HOUR)?.[2] ?? null));
  const point = {windAt: now - HOUR, seaAt: now - HOUR, hours: saved, waveFrom: waves === null ? undefined : rows.map(r => [r[0], waves]), coast: rows.map(r => [r[0], r[1], r[2], 0]),
    second: models === 'both' ? {windAt: now - HOUR, seaAt: now - HOUR, missing: [], coast: []} : {windAt: null, seaAt: null, missing: rows.map(r => r[0]), coast: rows.map(r => r[0])}};
  const events = alerts.map(name => ({name, from: start - HOUR, until: start + 9 * HOUR, expires: start + 9 * HOUR})), at = checked === undefined ? now - 60 : checked;
  const pack = {id: place.region, saved: now, points: {[place.point]: point}, buoys: [], tides: {}, zones: area.zones.map((zone, i) => ({zone, checked: at, events: i ? [] : events})), shore: [{zone: 'CAZ340', name: 'Coast', checked: at, events: []}]};
  change(pack, point);
  const ctx = {places, place, area, guide, day: DATE, slot: 7, offline: false, pack, view: 'trip', mode, target, rule: null, why, ...mode === 'Boat' ? {} : {styleGuide}, ...extra, now};
  return {...ctx, r: day.outlook(ctx)};
}
const comfort = ctx => why.comfortWhy(ctx.r, ctx), fishing = ctx => why.fishingWhy(ctx.r, ctx);
const all = v => [v, v, v], rough = [{wind: 9, gust: 14, from: 310, seas: 6.1, period: 12}, {wind: 10, gust: 16, from: 310, seas: 6.6, period: 12}, {wind: 11, gust: 18, from: 310, seas: 6.4, period: 11}];

// A missing height or period in the highlighted window used to look like a quiet sea.
test('Hourly names a swell gap beside the chosen hours and links those waters', async () => {
  const show = ctx => String(views.panel('hours', ctx));
  const gap = 'Missing swell data.';
  const first = trip([{}, {swell: null}, {}]);
  for (const ctx of [first, trip([null, {}, {}]), trip([{}, {}, {swellPeriod: 0}]), trip(all({swellPeriod: null}), {mode: 'Charter'})]) {
    const panel = show({...ctx, why: undefined});
    assert.ok(panel.indexOf(gap) >= 0 && panel.indexOf(gap) < panel.indexOf('class="hourly-table"'));
    assert.match(panel, /Current marine forecast.*mz=pzz645.*mz=pzz670/s);
  }
  // Before the coastal module arrives the default table can still open.
  // A missing offshore reading must not describe a Shore or dive forecast.
  for (const mode of ['Shore', 'Spearfishing']) {
    const pending = trip([{}, {swell: null}, {}], {mode, styleGuide: undefined});
    const panel = show(pending);
    assert.ok(!panel.includes(gap));
    assert.doesNotMatch(panel, /Current marine forecast.*mz=pzz645/s);
  }
  // A real zero, a gap after return and the source used for a saved table.
  const complete = trip(all({swell: 0}));
  assert.ok(!show(complete).includes(gap));
  assert.match(show(complete), /0 ft is valid/);
  assert.match(show(trip(all({swellPeriod: 0}))), /A period must exceed 0 s/);
  const saved = (ctx, other) => ({...ctx, r: {...ctx.r, previous: {...other.r.point, saved: other.pack.saved}}});
  assert.ok(!show(saved(first, complete)).includes(gap));
  assert.ok(show(saved(complete, first)).includes(gap));
  const {itineraryKey, boatNotice} = await load('itinerary');
  const plan = {...complete, heat: true};
  plan.itinerary = {key: itineraryKey(plan), notice: boatNotice, back: 12, shown: true, route: {complete: false}};
  assert.ok(show(plan).includes(gap));
  plan.itinerary.back = 9;
  assert.ok(!show(plan).includes(gap));
  try {
    ui.useSpanish(spanish);
    assert.match(show(first), /Faltan datos del mar de fondo.*Pronóstico marino actual/s);
    assert.match(show(first), /El período debe superar 0 s/);
    assert.match(text(views.panel('scores', first)), /El oleaje combina.*Una ráfaga/);
    assert.match(text(views.panel('warnings', trip(rough, {alerts: ['Gale Warning']}))), /ráfagas frecuentes de 34 a 47 nudos/);
  } finally { ui.useSpanish(undefined); }
});

test('the guest explains the entrance, nearby waters and which checks limit the selected fishing score', () => {
  const read = (ctx, key = 'scores') => text(views.panel(key, ctx));
  const ctx = trip(rough, {alerts: ['Small Craft Advisory']});
  const warning = read(ctx, 'warnings');
  assert.match(warning, /Wind or waves can endanger small boats/);
  assert.doesNotMatch(warning, /34–47 kt/);
  const both = trip(rough, {alerts: ['Gale Warning'], change({zones}) {
    zones[1].events = [...zones[0].events];
  }});
  const gale = read(both, 'warnings');
  assert.match(gale, /PZZ645 Gale Warning.*PZZ670 Gale Warning/);
  assert.equal(gale.match(/frequent gusts of 34–47 kt/g)?.length, 1);
  assert.match(read(trip(rough, {alerts: ['High Surf Advisory']}), 'warnings'), /Breaking waves near shore/);
  assert.match(read(ctx), /Seas combine local wind waves and swell.*A gust is a brief burst/);

  assert.match(warning, /harbor bar is shallow water at the entrance where waves can break/);
  assert.match(warning, /Point Piedras Blancas to Point Sal.*PZZ645.*10 nautical miles.*PZZ670.*10 to 60/);
  const other = {...ctx, area: {...ctx.area, zones: ['PZZ450']}};
  assert.doesNotMatch(read(other, 'warnings'), /Point Sal|PZZ670 covers/);
  assert.doesNotMatch(read(trip(rough, {mode: 'Shore'}), 'warnings'), /harbor bar/);
  assert.match(read(ctx), /23 ft.*deep-V/);
  assert.match(read(ctx), /~.*incomplete.*that date/);
  assert.doesNotMatch(read(ctx), /Missing or out of date/);
  for (const [sample, name] of [
    [{vis: null}, 'visibility'], [{gust: null}, 'Gusts'], [{wind: null}, 'Wind'],
    [{period: null}, 'Seas'], [{swell: null}, 'Swell'], [{swellPeriod: 0}, 'Swell']
  ]) {
    for (const hours of [[sample, {}, {}], [{}, {}, sample]]) {
      const limited = trip(hours);
      assert.equal(limited.r.fishing.partial, true);
      assert.ok(read(limited).includes('Missing or out of date · ' + name), JSON.stringify(sample));
    }
  }
  assert.doesNotMatch(read(trip(all({vis: 300}))), /Missing or out of date/);
  assert.match(read(trip(all({}), {models: 'NOAA'})), /Missing or out of date · comparison between forecasts/);
  assert.match(read(trip(all({}), {checked: null})), /Missing or out of date · alert check/);
  assert.match(read(trip(all({}), {change: (pack, p) => {p.seaAt -= 18 * HOUR;}})), /Missing or out of date · hourly forecast/);
  assert.match(read(trip([{}, null, {}])), /Missing or out of date · hourly forecast/);
  for (const [mode, target] of [['Shore', 'surfperch'], ['Spearfishing', 'halibut']]) {
    const coast = trip(all({}), {mode, target});
    assert.equal(coast.r.fishing.partial, true);
    assert.match(read(coast), /Missing or out of date · nearshore waves/);
    assert.doesNotMatch(read(coast), /23 ft powerboat|Missing or out of date · Rain/);
  }
});

test('the reported morning: comfort 2 and fishing 1.6 now say why, with the rules one tap away', async () => {
  const ctx = trip(rough), {r} = ctx;
  assert.deepEqual([r.comfortScore, r.fishing.score], [2, 1.6]);
  const said = 'At 8 am, NOAA forecasts waves from the northwest every 12 seconds. With seas of 6.6 ft and gusts of 18 kt, the ride should feel rough.';
  assert.equal(comfort(ctx), said);
  assert.equal(fishing(ctx), 'Fishing looks less promising with seas and wind. December is usually just fair for reef fish here.');
  // Before: both sheets led with limits, and named no reading at all.
  const earlier = await open(named((await around())[0], 'views')), was = text(earlier.panel('comfort', {...ctx, why: undefined}));
  assert.match(was, /Wind, gusts or seas exceed the reference boat limits\./);
  assert.doesNotMatch(was, /6\.6 ft|northwest|18 kt/);
  for (const key of ['comfort', 'scores']) {
    const html = String(views.panel(key, ctx)), [top, rest] = html.split('<details class="spot-score" >');
    const shown = text(top), below = text(rest);
    assert.ok(shown.indexOf('Comfort 2/10') < shown.indexOf(said) && shown.indexOf(said) < shown.indexOf('Fishing outlook 1.6/10'), 'comfort, its reason, then fishing');
    assert.doesNotMatch(shown, /our reference boat scores|We average three hourly scores|A current marine alert scores 1/);
    assert.equal(html.match(/<details/g).length, 1, 'one disclosure, closed');
    assert.match(below, /^How scores work/);
    assert.match(below, /Season.*3\.7.*First and last light.*\+0\.2.*Conditions.*−2\.3/);
    assert.doesNotMatch(shown, /starting score|\b(?:plus|minus|points)\b|3\.7|2\.3/);
    // Every sentence and number the sheet had is still there to read. Only its headings moved.
    for (const part of was.replace('Reading the scores Comfort 2/10 Dec 23 · 7 am – 10 am PT', '').replace('Fishing outlook 1.6/10', '|').split('|')) assert.ok(below.includes(part.trim()), part);
  }
  // The line under the headline names the readings too.
  assert.match(text(views.trip(ctx)), /Above comfort limits Seas peak at 6\.6 ft and gusts at 18 kt\. Expect it to feel rough\./);
  // Without the file with the reasons the sheet opens on the rules, as it did.
  const plain = String(views.panel('comfort', {...ctx, why: undefined}));
  assert.match(plain, /<details class="spot-score" open>/);
  assert.doesNotMatch(plain, /data-why/);
});

test('each thing that can set comfort is named, alone and together', () => {
  const cases = [
    ['seas', 2, all({seas: 5}), {}, 'At 7 am, NOAA forecasts waves from the northwest every 9 seconds. With seas of 5 ft, the ride should feel rough.'],
    ['swell over a quiet sea', 2, all({seas: 3, swell: 4.5, swellPeriod: 13}), {}, 'With swell of 4.5 ft every 13 seconds, the ride should feel rough.'],
    ['gusts', 2, all({wind: 9, gust: 19, from: 225}), {}, 'At 7 am, NOAA forecasts wind from the southwest. With gusts of 19 kt, the ride should feel rough.'],
    ['wind', 2, all({wind: 12, gust: 14, from: 0}), {}, 'At 7 am, NOAA forecasts wind from the north. With wind of 12 kt, the ride should feel rough.'],
    ['long swell', 2, all({seas: 3, swell: 3, swellPeriod: 17}), {}, 'With swell of 3 ft every 17 seconds, the ride should feel rough.'],
    ['long seas', 2, all({seas: 3, period: 16}), {}, 'At 7 am, NOAA forecasts waves from the northwest every 16 seconds. With seas of 3 ft, waves that far apart can make a small boat ride feel rough.'],
    ['fog on quiet water', 2, all({vis: 900}), {}, 'With visibility down to 0.6 mi, heading out by boat is not recommended.'],
    ['everything', 2, [{}, {wind: 20, gust: 28, seas: 9, period: 11, swell: 7, vis: 900}, {}], {}, 'At 8 am, NOAA forecasts waves from the northwest every 11 seconds. With seas of 9 ft, gusts of 28 kt and visibility down to 0.6 mi, the ride should feel rough.'],
    ['a little', 5, all({seas: 3}), {}, 'At 7 am, NOAA forecasts waves from the northwest every 9 seconds. With seas of 3 ft, the ride should feel a little bumpy.'],
    ['a little of both', 5, all({seas: 3, wind: 8, gust: 12}), {}, 'At 7 am, NOAA forecasts waves from the northwest every 9 seconds. With seas of 3 ft and gusts of 12 kt, the ride should feel choppy.'],
    ['a calm day', 10, all({}), {}, 'Seas peak at 2 ft and gusts at 6 kt. It should feel calm at this forecast point.'],
    ['an alert on calm water', 1, all({}), {alerts: ['Gale Warning']}, 'The Gale Warning makes this a poor time to head out by boat.'],
    ['two alerts and rough water', 1, all({seas: 7}), {alerts: ['Small Craft Advisory', 'Gale Warning']}, 'The Gale Warning and Small Craft Advisory make this a poor time to head out by boat. Seas of 7 ft will feel rough too.'],
  ];
  for (const [name, score, hours, options, said] of cases) {
    const ctx = trip(hours, options);
    assert.deepEqual([ctx.r.comfortScore, comfort(ctx)], [score, said], name);
    assert.ok(said.split(' ').length <= 36 && said.split(/\. /).length <= 2, name + ' is brief');
  }
  // A calm or bumpy trip keeps its reminder in the sheet, not only behind the disclosure.
  assert.match(text(String(views.panel('comfort', trip())).split('<details')[0]), /Check warnings, harbor entrance and return route\./);
});

test('a height is never joined to a period or direction from another model or hour', () => {
  // The rows hold the higher of two models. Their period and direction are NOAA's.
  assert.equal(comfort(trip(all({seas: 5}), {models: 'NOAA'})), 'With seas of 5 ft from the northwest every 9 seconds, the ride should feel rough.');
  assert.match(comfort(trip(all({seas: 5}))), /^At 7 am, NOAA forecasts waves from the northwest every 9 seconds\. With seas of 5 ft,/);
  assert.equal(comfort(trip(all({wind: 9, gust: 19, from: 225}), {models: 'NOAA'})), 'With gusts of 19 kt from the southwest, the ride should feel rough.');
  // The highest seas, not the longest period or the first hour, choose the hour.
  const mixed = trip([{seas: 3, period: 18}, {seas: 5, period: 8}, {seas: 4.5, period: 14}], {waves: null, change: (_, p) => { p.waveFrom = p.hours.map((h, i) => [h[0], [180, 270, 0][i]]); }});
  assert.equal(comfort(mixed), 'At 8 am, NOAA forecasts waves from the west every 8 seconds. With seas of 5 ft, the ride should feel rough.');
  // A direction that is absent, for another hour or out of range is left out. The period still stands.
  for (const change of [(_, p) => { p.waveFrom = undefined; }, (_, p) => { p.waveFrom = p.waveFrom.map(([t, d]) => [t + 6 * HOUR, d]); }, (_, p) => { p.waveFrom = p.waveFrom.map(([t]) => [t, null]); }])
    assert.equal(comfort(trip(all({seas: 5}), {change})), 'At 7 am, NOAA forecasts waves every 9 seconds. With seas of 5 ft, the ride should feel rough.');
  // The swell's height and period come from one model and hour. The direction in the file is for all waves, so it is not the swell's.
  assert.doesNotMatch(comfort(trip(all({seas: 3, swell: 4.5}))), /from the/);
  for (const [bearing, name] of [[0, 'north'], [22, 'north'], [23, 'northeast'], [90, 'east'], [135, 'southeast'], [180, 'south'], [225, 'southwest'], [270, 'west'], [315, 'northwest'], [338, 'north'], [360, 'north']])
    assert.ok(comfort(trip(all({seas: 5}), {waves: bearing})).includes('from the ' + name + ' every'), String(bearing));
});

test('a missing reading, check or forecast never sounds calm', () => {
  const calmWords = /\bcalm\b|comfortable/, denied = /don’t count on calm|doesn’t mean calm water/g;
  const cases = {
    'one model only': [trip(all({}), {models: 'NOAA'}), 5, /^Some hours or readings are missing\. Even with seas of 2 ft and wind of 4 kt, the estimate stops at 5\/10, so don’t count on calm\.$/],
    'no gust': [trip([{}, {gust: null}, {}]), 5, /^Some hours or readings are missing\./],
    'alerts not checked': [trip(all({}), {checked: null}), 1, /^Marine alerts need a fresh check\. Even with seas of 2 ft and wind of 4 kt, the estimate stops at 1\/10/],
    'a missing hour': [trip([{}, null, {}]), null, /^No comfort score doesn’t mean calm water\. Some hours or readings are missing\.$/],
    'no seas': [trip(all({seas: null, period: null})), null, /^No comfort score doesn’t mean calm water\. Some hours/],
    'no forecast': [trip(all({}), {pack: null}), null, /^No comfort score doesn’t mean calm water\. A fresh wind and wave forecast is needed\.$/],
    offline: [trip(all({}), {offline: true}), null, /^No comfort score doesn’t mean calm water\. This saved copy can’t check for new marine alerts\.$/],
    'a rough hour beside a missing one': [trip([{seas: 8}, null, {}]), null, /^Some hours or readings are missing\. With seas of 8 ft, the ride should feel rough\.$/],
    'rough and offline': [trip(all({seas: 8}), {offline: true}), null, /^This saved copy can’t check for new marine alerts\. With seas of 8 ft, the ride should feel rough\.$/],
    'bumpy with a gap': [trip(all({seas: 3, swellPeriod: null})), 4, /^At 7 am, NOAA forecasts waves .* With seas of 3 ft, the ride should feel at least a little bumpy\.$/],
    'under way': [trip(all({}), {now: day.windowStart(DATE, 7) + 1800}), 5, /^This window has started\. Even with seas of 2 ft and wind of 4 kt, the estimate stops at 5\/10/],
  };
  for (const [name, [ctx, score, said]] of Object.entries(cases)) {
    assert.equal(ctx.r.comfortScore ?? ctx.r.estimate?.score ?? null, score, name);
    assert.match(comfort(ctx), said, name);
    const page = [comfort(ctx), fishing(ctx), views.trip(ctx), String(views.panel('comfort', ctx)).split('<details')[0]].map(text).join(' ').replace(denied, '');
    assert.doesNotMatch(page, calmWords, name);
    assert.doesNotMatch(page, /undefined|NaN|\{\d\}/, name);
  }
});

test('a missed shore warning check and an old watch keep the instructions in two sentences', () => {
  const shore = trip(all({}), {mode: 'Shore', target: 'surfperch', change: pack => { pack.shore[0].checked = null; }});
  assert.equal(comfort(shore), 'No comfort score · Coastal flood and surf alerts were not checked. See weather.gov before going to the shore.');
  const watch = trip(all({wind: 16, gust: 22, seas: 4.1, period: 17, vis: 300}), {models: 'NOAA', alerts: ['Gale Watch']});
  assert.match(comfort(watch), /Gale Watch.+poor time.+Visibility down to 0\.2 mi\./);
  assert.ok(comfort(watch).split(/\s+/).length <= 35);
});

test('rounding differences do not leak the arithmetic into the outlook', () => {
  const ctx = trip([{wind: 6, gust: 9, seas: 3, period: 10}, {wind: 7, gust: 11, seas: 3, period: 10}, {wind: 7, gust: 11, seas: 3.1, period: 10}]);
  const {score, base, tide, light, deduction} = ctx.r.fishing;
  assert.equal(score, 3.4);
  assert.equal(Math.round((base + tide + light - deduction) * 10), 35);
  assert.match(fishing(ctx), /^Fishing looks less promising with seas and wind\./);
  assert.doesNotMatch(fishing(ctx), /\d|starting score|\b(?:plus|minus|points)\b/);
});

test('fishing names the limit that decides it, or what these hours take away', () => {
  const said = (hours, options) => fishing(trip(hours, options));
  assert.equal(said(all({}), {alerts: ['Gale Warning']}), 'This marine alert limits the fishing outlook: Gale Warning.');
  assert.equal(said(all({}), {alerts: ['Small Craft Advisory'], target: 'yellowtail'}).includes('Small Craft Advisory'), trip(all({}), {alerts: ['Small Craft Advisory'], target: 'yellowtail'}).r.fishing.score === 3);
  assert.match(said(all({}), {pack: null}), /^There is no forecast for this trip yet\. December/);
  assert.match(said(all({seas: 6})), /Fishing looks less promising with seas\./);
  assert.match(said(all({wind: 14, gust: 16})), /Fishing looks less promising with wind\./);
  assert.match(said(all({vis: 900})), /Fishing looks less promising with low visibility\./);
  assert.match(said(all({seas: null, period: null})), /^Some forecast readings are missing or old\./);
  assert.equal(said(all({}), {checked: null}), 'Marine alerts still need a fresh check.');
  assert.doesNotMatch(said(all({})), /less promising/, 'a quiet day takes nothing away');
  assert.match(said(all({}), {target: 'bluefin'}), /^There is little seasonal information for bluefin tuna\./);
  assert.equal(fishing({...trip(), day: '2027-01-01'}), 'Season rules limit what you can keep. Check the rules for this trip.');
  // A limit that is not what holds the score down is not named as its reason.
  const low = trip(all({seas: 9, wind: 25, gust: 32}), {alerts: ['Small Craft Advisory']});
  assert.ok(low.r.fishing.cap === 3 && low.r.fishing.score < 3);
  assert.match(fishing(low), /Fishing looks less promising with seas and wind\./);
  assert.doesNotMatch(fishing(low), /Small Craft Advisory/);
  for (const mode of ['Boat', 'Charter']) for (const target of ['reef-fish', 'halibut', 'lingcod', 'dungeness']) {
    const outlook = said(rough, {mode, target});
    assert.doesNotMatch(outlook, /\d|starting score|\b(?:plus|minus|points)\b/);
    assert.ok(outlook.split(/\. /).length <= 2, outlook);
  }
});

test('fishing leads with the stronger seasonal or weather factor, or a promising window without a guarantee', () => {
  const copy = (ctx, values) => fishing({...ctx, r: {...ctx.r, fishing: {...ctx.r.fishing, ...values}}});
  const quiet = trip(), waves = trip(all({seas: 3.1}));
  assert.equal(copy(waves, {base: 2.1, deduction: 0.4, light: 0, score: 1.9}),
    'December is usually slow for reef fish here. Fishing looks less promising with seas.');
  assert.equal(copy(quiet, {base: 2.1, light: 0, score: 2.1}),
    'December is usually slow for reef fish here. The forecast shows light seas.');
  assert.equal(copy(quiet, {base: 3.5, tide: 0.8, light: 0.2, score: 4.5}).split('. ')[0], 'Fishing may be better with tide timing and morning light');
  assert.match(copy(quiet, {base: 7, score: 7.2}), /^This looks like a good time to try fishing\./);
});

test('the named limits are the ones that set the score, on and beside every threshold', () => {
  const range = {seas: [2, 2.5, 2.6, 3, 3.1, 4, 4.1, 5, 5.1], gust: [6, 11, 11.1, 15, 15.1, 22, 22.1], wind: [4, 7, 7.1, 10, 10.1, 15, 15.1], swell: [1, 2.5, 2.6, 3.1, 4, 4.1, 5.1], swellPeriod: [9, 14.9, 15], period: [9, 14.9, 15], vis: [2999, 3000]};
  const feel = {Boat: {2: /feel rough\.$|not recommended\.$/, 5: /a little bumpy\.$|choppy\.$/, 10: /should feel calm/}, Charter: {3: /feel rough\.$/, 6: /a little bumpy\.$|choppy\.$/, 9: /should feel calm/}};
  let seen = 0;
  for (const mode of ['Boat', 'Charter']) for (const [a, first] of Object.entries(range)) for (const [b, second] of Object.entries(range)) if (a < b) for (const x of first) for (const y of second) {
    const v = {[a]: x, [b]: y};
    v.gust = Math.max(v.gust ?? 6, v.wind ?? 4);
    const ctx = trip(all(v), {mode}), score = ctx.r.comfortScore;
    assert.match(comfort(ctx), feel[mode][score], `${mode} ${JSON.stringify(v)} ${score}`);
    seen++;
  }
  assert.equal(seen, 1194, 'every pair of readings, for both boats');
});

const iso = t => new Date(t * 1000).toISOString();
test('shore, dive and charter reasons use their own readings and limits', async t => {
  const start = day.windowStart(DATE, 7), now = start - 14 * HOUR, place = places.ports.find(p => p.id === 'morro-bay');
  t.mock.method(globalThis, 'fetch', async () => Response.json({schema_version: 1, source_id: 'cdip-mop', region_id: place.region, generated_at: iso(now), sources: [{id: 'cdip-SL345', issuedAt: iso(now), kind: 'forecast', outcome: 'ok'}],
    nearshore: [{id: 'SL345', name: 'Morro Rock', lat: 35.36503, lon: -120.87659, sourceId: 'cdip-SL345', issuedAt: iso(now), fetchedAt: iso(now),
      hours: Array.from({length: 8}, (_, i) => ({at: iso(start - start % 10800 + (i - 2) * 10800), waveFt: i === 2 ? 4 : 2, periodS: i === 3 ? 15 : 9, directionDeg: 230, qualityFlag: 1, secondaryFlag: 0}))}]}));
  assert.equal(comfort(trip(all({}), {mode: 'Shore', target: 'surfperch'})), 'Missing wave readings hold this to 5/10, so don’t count on calm.');
  await new Promise(done => styleGuide.load(place, 'Shore', now, done));
  const shore = trip(all({wind: 12, gust: 14}), {mode: 'Shore', target: 'surfperch'});
  // The highest wave and the longest gap come from different hours, so each is its own "up to".
  assert.equal(comfort(shore), 'Wind of 12 kt and waves up to 4 ft, up to 15 seconds apart. Expect it to feel uncomfortable.');
  assert.match(fishing(shore), /Fishing looks less promising with waves and wind\./);
  assert.doesNotMatch(text(views.panel('scores', shore)), /Missing or out of date/);
  const dive = options => comfort(trip(all({}), {mode: 'Spearfishing', target: 'halibut', ...options}));
  assert.equal(dive({alerts: ['Gale Warning']}), 'A marine alert (Gale Warning) sets this to 1/10. Check the Gale Warning and watch the entry with your buddy.');
  assert.match(dive({}), /^Waves up to 4 ft, up to 15 seconds apart\. Expect it to feel uncomfortable\.$/);
  const charter = (hours, options) => comfort(trip(hours, {mode: 'Charter', ...options}));
  assert.equal(charter(all({seas: 5, gust: 16})), 'At 7 am, NOAA forecasts waves from the northwest every 9 seconds. With seas of 5 ft and gusts of 16 kt, the ride should feel choppy.');
  assert.equal(charter(all({}), {alerts: ['Gale Warning']}), 'A marine alert (Gale Warning) sets this to 1/10. Ask your captain about the Gale Warning before traveling.');
  // A sheet for each style: its own reason, and its own rules below.
  for (const [mode, rule] of [['Shore', /Start at 10, with a minimum of 1/], ['Spearfishing', /Dive comfort rates the surface only/], ['Charter', /Your captain decides whether to sail/]]) {
    const [top, below] = String(views.panel('comfort', trip(all({}), {mode, target: 'halibut'}))).split('<details');
    assert.equal(top.match(/<p data-why>/g).length, 2, mode);
    assert.doesNotMatch(text(top), rule);
    assert.match(text(below), rule);
  }
});

test('a Charter trip that lacks only its marine bulletin check says so, and no other gap is blamed on it', async () => {
  const start = day.windowStart(DATE, 7), missing = 'Marine bulletins need a fresh check.', landing = 'No comfort score doesn’t mean calm water. Confirm the sailing and latest conditions with the landing.';
  const charter = (hours, options) => trip(hours, {mode: 'Charter', ...options}), said = ctx => text(comfort(ctx));
  const top = ctx => String(views.panel('comfort', ctx)).split('<details')[0], sheet = ctx => text(top(ctx));
  const SCA = 'Small Craft Advisory', caution = 'No comfort score doesn’t mean calm water. Ask your captain about the Small Craft Advisory before traveling.';
  // Each differs from a rated trip by the check alone. Its score stays away until the check is complete.
  const due = [
    ['never checked', all({}), {checked: null}, 9, landing],
    ['seven hours old', all({}), {checked: start - 21 * HOUR}, 9, landing],
    ['one zone of two', all({}), {change: pack => { pack.zones[1].checked = null; }}, 9, landing],
    ['a known advisory', all({}), {checked: null, alerts: [SCA]}, 1, caution],
    ['some roll from NOAA alone', all({seas: 4}), {checked: null, models: 'NOAA'}, 6, landing],
    ['rough seas', all({seas: 6}), {checked: null, models: 'NOAA'}, 3, 'With seas of 6 ft from the northwest every 9 seconds, the ride should feel rough.'],
    ['under way', all({}), {checked: null, now: start + HOUR}, 9, landing],
  ];
  for (const [name, hours, options, score, rest] of due) {
    const ctx = charter(hours, options), full = charter(hours, {...options, checked: undefined, change: undefined});
    assert.equal(ctx.r.comfortScore, null, name);
    assert.equal(said(ctx), `${missing} ${rest} Check again`, name);
    assert.match(top(ctx), /<p data-why><strong>Marine bulletins need a fresh check\.<\/strong>[^]*data-do="refresh"/, name);
    assert.match(String(views.panel('comfort', ctx)), /data-do="warnings"/, name);
    // The heading repeats the tile's status, so the button alone says Check again.
    assert.match(sheet(ctx), /Ride comfort Unavailable /, name);
    assert.equal(sheet(ctx).split('Check again').length, 2, name);
    assert.ok(sheet(full).includes(`Ride comfort ${score}/10 `), name);
    // The answer with every check has its score and none of these words.
    assert.equal(full.r.comfortScore, score, name);
    assert.doesNotMatch(sheet(full) + text(views.trip(full)), /fresh check/, name);
    assert.doesNotMatch(top(full), /data-do="refresh"/, name);
    assert.equal(ctx.r.fishing.base, full.r.fishing.base, name);
  }
  assert.match(text(views.trip(charter(all({}), {checked: null, alerts: [SCA]}))), /Check your sailing Ask your captain about the Small Craft Advisory before traveling\./);
  // The score is missing for another reason, so a bulletin check would not bring it back.
  const old = (pack, point) => { point.windAt = point.seaAt = start - 34 * HOUR; };
  const expired = pack => { pack.zones[0].events[0].expires = start - 15 * HOUR; };
  const other = {
    'no forecast': {pack: null}, 'an old forecast': {checked: null, change: old}, 'one model only': {checked: null, models: 'NOAA'},
    'one model, all checked': {models: 'NOAA'}, 'no signal': {checked: null, offline: true}, 'no signal, once checked': {offline: true},
    'a completed trip': {checked: null, now: start + 3 * HOUR}, 'an expired bulletin': {alerts: [SCA], change: expired},
  };
  for (const [name, options] of Object.entries(other)) {
    const ctx = charter(all({}), options);
    assert.equal(ctx.r.comfortScore, null, name);
    assert.doesNotMatch(top(ctx), /data-do="refresh"/, name);
    assert.match(sheet(ctx), /Ride comfort Unavailable /, name);
    assert.doesNotMatch(sheet(ctx), /Check again/, name);
    // The one case with every bulletin checked names the comparison first (edition 147, below).
    const lead = name === 'one model, all checked' ? 'We don’t have full readings from both forecasts for this time. ' : '';
    assert.ok(said(ctx).startsWith(lead + 'No comfort score doesn’t mean calm water. '), name);
  }
  for (const hours of [[{}, null, {}], all({seas: null, period: null})]) assert.equal(said(charter(hours, {checked: null})), landing, 'a missing reading');
  assert.match(said(charter(all({}), other['an expired bulletin'])), /Check for updates on the Small Craft Advisory before leaving\.$/);
  assert.match(said(charter(all({}), other['a completed trip'])), /Choose a future departure to compare conditions\.$/);
  // The other styles keep their words.
  assert.match(comfort(trip(all({}), {checked: null})), /^Marine alerts need a fresh check\. Even with/);
  for (const mode of ['Shore', 'Spearfishing']) assert.doesNotMatch(sheet(trip(all({}), {mode, target: 'halibut', checked: null})), /Marine bulletins need a fresh check|data-do="refresh"/);
  for (const mode of ['Boat', 'Shore', 'Spearfishing']) assert.match(top(trip([{}, null, {}], {mode, target: 'halibut', checked: null})), /<h3 class="outlook-top">[^<]+<b>Check again<\/b>/, mode);
  // The edition before had the failure: nothing told this trip from one the landing should settle.
  const texts = await Promise.all(files('reasons').map(f => readFile(join(root, f), 'utf8')));
  const was = await open(files('reasons')[texts.findIndex(code => code.includes(missing)) - 1]), earlier = charter(all({}), {checked: null});
  assert.equal(String(was.comfortWhy(earlier.r, earlier)), landing);
});

test('a Charter trip kept from a score only by the second forecast says so, with no button, and nothing else is blamed on it', async () => {
  const start = day.windowStart(DATE, 7), now = start - 14 * HOUR, SCA = 'Small Craft Advisory';
  const OLD = 'The second forecast is too old to compare.', PART = 'We don’t have full readings from both forecasts for this time.';
  const landing = 'No comfort score doesn’t mean calm water. Confirm the sailing and latest conditions with the landing.';
  const second = change => (_, point) => change(point.second), charter = (change, options, hours = all({})) => trip(hours, {mode: 'Charter', change: second(change), ...options});
  const top = ctx => String(views.panel('comfort', ctx)).split('<details')[0], run = (key, seconds) => s => { s[key] = now - seconds; };
  // 18 hours still compares. One second more does not, for the wind or the seas.
  for (const key of ['windAt', 'seaAt']) {
    const limit = charter(run(key, 18 * HOUR)), older = charter(run(key, 18 * HOUR + 1));
    assert.deepEqual([limit.r.comfortScore, older.r.comfortScore], [9, null], key);
    assert.doesNotMatch(comfort(limit), /second forecast|both forecasts/, key);
    assert.equal(comfort(older), `${OLD} ${landing}`, key);
  }
  const both = s => { s.windAt = s.seaAt = now - 18 * HOUR - 1; }, hole = s => { s.missing = [start + HOUR]; };
  const cases = {
    'both runs old': [both, OLD], 'under way': [both, OLD, {now: start + HOUR}], 'no second forecast': [s => { s.windAt = s.seaAt = null; s.missing = [0, 1, 2].map(i => start + i * HOUR); }, PART],
    'no second seas': [s => { s.seaAt = null; }, PART], 'one hour of three': [hole, PART], 'an old run with a gap': [s => { both(s); hole(s); }, PART],
  };
  for (const [name, [change, said, options]] of Object.entries(cases)) {
    const ctx = charter(change, options), shown = top(ctx);
    assert.equal(ctx.r.comfortScore, null, name);
    assert.equal(comfort(ctx), `${said} ${landing}`, name);
    assert.ok(text(shown).includes(`Ride comfort Unavailable Dec 23 · 7 am – 10 am PT ${said} ${landing}`), name);
    assert.doesNotMatch(shown, /data-do="refresh"|Check again/, name);
  }
  // Another cause, or more than one, keeps the words it had. The bulletin check has its button only where it alone would bring the score back.
  const zones = change => (pack, point) => { both(point.second); change(pack.zones); }, main = (_, point) => { both(point.second); point.windAt = now - 19 * HOUR; };
  const other = {
    'no bulletin times either': {checked: null}, 'one zone unread': {change: zones(z => { z[1].checked = null; })}, 'an old bulletin check': {checked: now - 7 * HOUR},
    'no signal': {offline: true}, 'a completed trip': {now: start + 3 * HOUR}, 'no forecast': {pack: null}, 'an old main run': {change: main},
    'a run time still to come': {change: second(s => { s.windAt = now + 60; })}, 'an unreadable list': {change: second(s => { s.missing = null; })},
    'an advisory without its check': {alerts: [SCA], checked: null}, 'an expired advisory': {alerts: [SCA], change: zones(z => { z[0].events[0].expires = now - HOUR; })},
  };
  const texts = await Promise.all(files('reasons').map(f => readFile(join(root, f), 'utf8'))), prior = texts.findIndex(code => code.includes(OLD)) - 1;
  const was = await open(files('reasons')[prior]), oldUi = await open(named(texts[prior], 'ui'));
  const same = (ctx, name) => { assert.equal(String(comfort(ctx)), String(was.comfortWhy(ctx.r, ctx)), name); assert.doesNotMatch(text(comfort(ctx)), /second forecast|both forecasts/, name); };
  for (const [name, options] of Object.entries(other)) { const ctx = charter(both, options); assert.equal(ctx.r.comfortScore, null, name); same(ctx, name); }
  for (const [name, hours] of [['a missing main hour', [{}, null, {}]], ['no main seas', all({seas: null, period: null})]]) same(charter(both, {}, hours), name);
  assert.doesNotMatch(top(charter(both, {checked: null})), /data-do="refresh"/, 'a bulletin check would not bring this score back');
  // One model can still show rough water or some roll, and a checked advisory still decides.
  for (const [score, hours, options] of [[3, all({seas: 6})], [6, all({seas: 4})], [1, all({}), {alerts: [SCA]}]]) {
    const ctx = charter(both, options, hours);
    assert.equal(ctx.r.comfortScore, score);
    same(ctx, 'score ' + score);
  }
  for (const [mode, target] of [['Boat', 'reef-fish'], ['Shore', 'surfperch'], ['Spearfishing', 'halibut']]) same(charter(both, {mode, target}), mode);
  // Before, the same trip had only the advice. Spanish keeps that, with no English among it.
  const ctx = charter(both);
  assert.equal(was.comfortWhy(ctx.r, ctx), landing);
  try {
    // Each edition keeps its language choice in the UI module it imports.
    oldUi.useSpanish(spanish);
    ui.useSpanish(spanish);
    const es = {...ctx, r: day.outlook(ctx)};
    assert.equal(comfort(es), was.comfortWhy(es.r, es));
    assert.match(comfort(es), /^Que no haya calificación de comodidad/);
    assert.doesNotMatch(comfort(es), /forecast/);
  } finally { ui.useSpanish(undefined); oldUi.useSpanish(undefined); }
});

test('the same reasons explain a spot, a port highlight and a boat plan over the limits', async () => {
  const [{spotInfo, options}, {groupScore}, {spotlight, leaders}] = await Promise.all(['spot-info', 'spots', 'highlights'].map(load));
  const ctx = {...trip(rough), mapGroup: 'rock'}, rating = {context: ctx, ...groupScore(ctx, ['reef-fish'])};
  const spot = {letter: 'A', name: 'Reef · 3 mi NW', origin: 'Morro Bay', rating, sample: 60, run: 15, rank: 2, score: rating.score, best: null};
  assert.ok(text(spotInfo(ctx, spot)).includes(fishing(ctx)));
  assert.doesNotMatch(text(spotInfo({...ctx, why: undefined}, spot)), /starting score/);
  const list = text(options(ctx, {picks: [{...spot, distance: 5000}], name: () => 'Reef'}, [0, 0, 1, 1]));
  assert.match(list, /With seas of 6\.6 ft and gusts of 18 kt, the ride should feel rough\./);
  const id = leaders(ctx)[0].id, sheet = text(spotlight(ctx, id));
  assert.match(sheet, /Fishing outlook 1\.6\/10 Fishing looks less promising with seas and wind\./);
  assert.match(sheet, /With seas of 6\.6 ft and gusts of 18 kt, the ride should feel rough\./);
  // The boat day reads each hour on its own.
  const {tripHours} = await load('itinerary'), hour = tripHours(ctx)({...ctx.place, rating: null}, ctx.r.start + HOUR);
  assert.equal(hour.over, true);
  assert.equal(why.hourWhy({...hour.reading, at: hour.at}), 'At 8 am, expect seas of 6.6 ft and gusts of 16 kt.');
});

test('every reason has its Spanish, and says the same', () => {
  const missed = new Set(), copy = new Proxy(spanish.copy, {getOwnPropertyDescriptor(words, key) {
    if (!Object.hasOwn(words, key)) missed.add(key);
    return Object.getOwnPropertyDescriptor(words, key);
  }});
  const samples = [trip(rough), trip(all({})), trip(all({seas: 3})), trip(all({seas: 3, wind: 8, gust: 12})), trip(all({vis: 900})), trip(all({seas: 3, period: 16})), trip(all({}), {models: 'NOAA'}), trip(all({}), {checked: null}),
    trip([{}, null, {}]), trip(all({wind: 9, gust: 19})), trip(all({seas: 9}), {alerts: ['Gale Warning']}), trip(rough, {mode: 'Charter'}), trip(all({}), {mode: 'Charter', alerts: ['Gale Warning']}), trip(all({}), {mode: 'Charter', checked: null}), trip(all({wind: 12, gust: 14}), {mode: 'Shore', target: 'surfperch'})];
  try {
    ui.useSpanish({copy, hazards: spanish.hazards});
    samples.push(trip([{wind: 6, gust: 9, seas: 3, period: 10}, {wind: 7, gust: 11, seas: 3, period: 10}, {wind: 7, gust: 11, seas: 3.1, period: 10}]));
    const read = samples.map(ctx => { const es = {...ctx, r: day.outlook(ctx)}; missed.clear(); return [comfort(es), fishing(es), [...missed]]; });
    assert.match(read.at(-1)[1], /^La pesca pinta peor con oleaje y viento\./);
    assert.equal(read[0][0], 'A las 8:00, la NOAA prevé olas del noroeste cada 12 segundos. Con oleaje de 6.6 ft y ráfagas de 18 kt, el viaje se sentirá agitado.');
    assert.equal(read[0][1], 'La pesca pinta peor con oleaje y viento. En diciembre la pesca de peces de arrecife aquí suele ser regular.');
    for (const [a, b, gaps] of read) {
      // A finished Spanish sentence can pass through the catalog again. An English key cannot.
      assert.deepEqual(gaps.filter(key => /\b(the|of|is|for|from|not|this|and|every)\b/i.test(key)), []);
      assert.doesNotMatch(a + ' ' + b, /\b(the|of|and|for|from|seas|wind|gusts|waves|expect|month)\b/i, a + ' ' + b);
    }
  } finally { ui.useSpanish(undefined); }
});

test('the scoring files are the ones served before, and a rating is the same with or without its reasons', async () => {
  // This edition adds words only. The modules that score a trip keep the address, and so the bytes, of the edition before it.
  const [was, now] = await around();
  for (const id of ['day', 'outlook']) { assert.ok(named(was, id), id); assert.equal(named(now, id), named(was, id)); }
  const ctx = trip(rough), before = JSON.stringify(ctx.r);
  const [oldReason, plainReason, warningReason] = files('reasons').slice(-3);
  const apps = await Promise.all(files('app').map(f => readFile(join(root, f), 'utf8')));
  const priorApp = apps.findLast(app => named(app, 'reasons') === oldReason);
  const plainApp = apps.findLast(app => named(app, 'reasons') === plainReason);
  for (const id of ['day', 'outlook']) assert.equal(named(priorApp, id), named(plainApp, id));
  const currentApp = apps.at(-1);
  assert.equal(named(currentApp, 'reasons'), warningReason);
  assert.equal(named(currentApp, 'outlook'), named(plainApp, 'outlook'));
  assert.notEqual(named(currentApp, 'day'), named(plainApp, 'day'));
  assert.match((await open(oldReason)).fishingWhy(ctx.r, ctx), /starting score/);
  comfort(ctx); fishing(ctx); why.tripLine(ctx.r, ctx); views.panel('comfort', ctx);
  assert.equal(JSON.stringify(ctx.r), before);
});
