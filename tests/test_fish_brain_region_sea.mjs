// Fish Brain wave 2 rs (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice rs; DESIGN-BRAIN step 4: "The daily result
// remains available for every region/target/mode even when there is no trip"): every door region's sea where a boat leaves
// from, today and tomorrow (server/advisor/fish-brain-sea.ts). Contracts: (1) each of the 21 door regions has a departure:
// each home port of the region at its own forecast point, or the region's own forecast point, said so; every departure
// point is a point of the region's own release, so a published feed can rate it; (2) the calls are the reference-boat sea
// call (score/safety.ts) at that one point: go names the point's comfort and hours, an NWS alert in any of the region's zones
// or rough seas is a no-go, an old alert check a no-call; charter = the captain decides with the boat sea, kayak = a boat
// no-go is a no-go and otherwise not cleared, shore and pier not cleared, spear its own not-cleared reason; (3) no forecast,
// another region's forecast or an unusable run gives no call, with the reason; (4) after the day's fishing hours today is
// day-over and tomorrow still has its call; (5) only the admin door carries `sea` (the FB01 card's door does not), over the
// door's own feed reads; (6) the trip controls show the block for the chosen way of fishing, naming no fishing place.
// Synthetic feeds, values invented; the regions and catalogs are the repository's own. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const RELEASES = {};
for (const id of readdirSync(new URL('../regions/', import.meta.url))) {
  if (!existsSync(new URL(`../regions/${id}/region.json`, import.meta.url))) continue;
  const r = read(`../regions/${id}/region.json`);
  if (r.status !== 'draft') RELEASES[id] = r;
}
globalThis.REGIONS ??= RELEASES;
const sea = await import('../server/advisor/fish-brain-sea.ts');
const door = await import('../server/advisor/fish-brain-door.ts');
const GROUND_NAMES = Object.values(read('../catalog/advisor/best-bet-grounds.json').regions).flat().map(g => g.name);
const {NO_THRESHOLDS, SHORE_NOT_BOAT, CAPTAIN_DECIDES, DAY_OVER} = await import('../server/advisor/score/safety.ts');
const PORTS = read('../catalog/home-ports.json').ports;

const NOW = Date.parse('2026-12-08T17:00:00Z');   // 09:00 PST
const iso = hoursAgo => new Date(NOW - hoursAgo * 3_600_000).toISOString();
const HOURS = Array.from({length: 48}, (_, h) => Date.parse('2026-12-08T08:00:00Z') / 1000 + h * 3600);   // 12-08 and 12-09, PST
const series = (values, hours = HOURS) => ({hourly_units: {time: 'unixtime', ...Object.fromEntries(Object.keys(values).map(k => [k, /direction/.test(k) ? '°' : /period/.test(k) ? 's' : /height/.test(k) ? 'ft' : 'kn']))},
  hourly: {time: hours, ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, hours.map(() => v)]))}});
const CALM = {wind: {wind_speed_10m: 6, wind_gusts_10m: 9, wind_direction_10m: 300}, wave: {wave_height: 2, wave_period: 10, wind_wave_height: 0.3, wind_wave_period: 4, swell_wave_height: 2, swell_wave_period: 10}};
const ROUGH = {wind: {wind_speed_10m: 30, wind_gusts_10m: 40, wind_direction_10m: 300}, wave: {wave_height: 14, wave_period: 8, wind_wave_height: 8, wind_wave_period: 6, swell_wave_height: 12, swell_wave_period: 12}};
/** One region's published feeds: every forecast point with the same sea, an alert check per zone. */
function feeds(id, {ageH = 4, alertH = 1, alerts = {}, seaState = CALM, regionId = id, hours = HOURS} = {}) {
  const rel = RELEASES[id];
  const run = {last_run_initialisation_time: NOW / 1000 - ageH * 3600};
  const zones = [...new Set(Object.values(rel.marine_zones))];
  return {
    intel: {region_id: regionId, completed_at: iso(ageH), forecast: {requested_points: rel.forecast_points.map(p => [p.id, p.latitude, p.longitude]),
      models: {gfs_global: {meta: run, data: rel.forecast_points.map(() => series(seaState.wind, hours))}, ncep_gfswave016: {meta: run, data: rel.forecast_points.map(() => series(seaState.wave, hours))}}}},
    daily: {schema_version: 1, region_id: id, generated_at: iso(1), reports: [], health: {}, catch_probability: null, bite_score: null,
      sources: Object.fromEntries(zones.map(z => [`alerts-${z}`, {status: 'ok', checked_at: iso(alertH), data: {alerts: alerts[z] ?? []}}]))},
  };
}
const DOOR = Object.fromEntries(door.DOOR_REGIONS.map(r => [r.id, r]));
const seaOf = (id, f, now = NOW) => sea.regionSea({regionId: id, regionName: DOOR[id].name, fallback: DOOR[id].forecast_point, release: RELEASES[DOOR[id].feed.region_id],
  intel: f?.intel ?? null, daily: f?.daily ?? null, date: new Date(now - 8 * 3_600_000).toISOString().slice(0, 10), now});
const calls = (s, angler, i = 0) => s.departures[i].calls[angler].map(c => [c.date, c.call]);

test('wave 2 rs: every one of the 21 door regions has a departure at a point of its own release', () => {
  assert.equal(door.DOOR_REGIONS.length, 21);
  let harbors = 0;
  for (const r of door.DOOR_REGIONS) {
    const s = seaOf(r.id, null);
    const own = PORTS.filter(p => p.region === r.id && p.forecast_point);
    assert.ok(s.departures.length >= 1, r.id);
    if (own.length) {
      harbors++;
      assert.deepEqual(s.departures.map(d => [d.kind, d.point.id, d.note]), own.map(p => ['harbor', p.forecast_point, null]), r.id);
      assert.deepEqual(s.departures.map(d => d.from), own.map(p => p.name), r.id);
    } else {
      assert.deepEqual(s.departures.map(d => [d.kind, d.point.id, d.from, d.note]), [['forecast point', r.forecast_point.id, r.forecast_point.name, sea.NO_HOME_PORT]], r.id);
    }
    const rel = RELEASES[r.feed.region_id];
    for (const d of s.departures) {
      assert.ok(rel.forecast_points.some(p => p.id === d.point.id), `${r.id} ${d.point.id} is a point of its own release`);
      assert.equal(d.point.name, rel.forecast_points.find(p => p.id === d.point.id).name);
    }
    // No forecast: no call, said, for every departure.
    assert.match(s.missing, /no readable forecast feed/);
    assert.ok(s.departures.every(d => d.missing === s.missing && Object.values(d.calls).every(c => c.length === 0)));
  }
  assert.equal(harbors, 9, 'nine regions have a reviewed home port today');
  assert.deepEqual(seaOf('morro-bay', null).departures.map(d => d.from), ['Morro Bay', 'Port San Luis · Avila Beach']);
});

test('wave 2 rs: a calm sea with a current alert check is open from the harbor today and tomorrow, for an own boat only', () => {
  const s = seaOf('bodega-point-reyes', feeds('bodega-point-reyes'));
  assert.deepEqual([s.version, s.label, s.dates, s.advisories_checked, s.missing, s.forecast_age_hours], [sea.REGION_SEA_VERSION, 'early, unproven', ['2026-12-08', '2026-12-09'], true, null, 4]);
  assert.deepEqual(s.zones, ['PZZ540', 'PZZ570', 'PZZ545', 'PZZ571']);
  assert.deepEqual(calls(s, 'small_boat'), [['2026-12-08', 'go'], ['2026-12-09', 'go']]);
  const [today, tomorrow] = s.departures[0].calls.small_boat;
  assert.match(today.why[0], /^Bodega outer coast: bumpy 09:00-18:00$/, 'only the blocks left today');
  assert.match(tomorrow.why[0], /^Bodega outer coast: bumpy 06:00-18:00$/);
  assert.deepEqual(calls(s, 'charter'), [['2026-12-08', 'captain-decides'], ['2026-12-09', 'captain-decides']]);
  assert.equal(s.departures[0].calls.charter[0].why[0], CAPTAIN_DECIDES);
  assert.equal(s.departures[0].calls.charter[0].sea, 'go');
  assert.deepEqual(calls(s, 'kayak'), [['2026-12-08', 'cannot-clear'], ['2026-12-09', 'cannot-clear']]);
  assert.deepEqual(s.departures[0].calls.shore[0].why, [NO_THRESHOLDS, SHORE_NOT_BOAT]);
  assert.deepEqual(s.modes, {private_boat: 'small_boat', charter: 'charter', kayak: 'kayak', shore: 'shore', pier: 'shore', spear: null});
  assert.match(s.not_cleared.spear, /spearfishing or freediving/);
  assert.match(s.scope, /Not the fishing grounds, not the harbor bar and not a trip call/);
});

test('wave 2 rs: an NWS alert in any of the region\'s zones, or rough seas, keeps a boat in; an old alert check makes no call', () => {
  // A Small Craft Advisory in the outer waters until 03:00 tomorrow: today no-go, tomorrow open.
  const sca = seaOf('bodega-point-reyes', feeds('bodega-point-reyes', {alerts: {PZZ570: [{event: 'Small Craft Advisory', ends: '2026-12-09T11:00:00Z'}]}}));
  assert.deepEqual(calls(sca, 'small_boat'), [['2026-12-08', 'no-go'], ['2026-12-09', 'go']]);
  assert.deepEqual(sca.departures[0].calls.small_boat[0].why, ['Small Craft Advisory']);
  assert.deepEqual(calls(sca, 'kayak'), [['2026-12-08', 'no-go'], ['2026-12-09', 'cannot-clear']], 'a boat no-go is a kayak no-go');
  assert.deepEqual([sca.departures[0].calls.charter[0].call, sca.departures[0].calls.charter[0].sea], ['captain-decides', 'no-go']);
  const rough = seaOf('big-sur-coast', feeds('big-sur-coast', {seaState: ROUGH}));
  assert.deepEqual(calls(rough, 'small_boat'), [['2026-12-08', 'no-go'], ['2026-12-09', 'no-go']]);
  assert.deepEqual(rough.departures[0].calls.small_boat[0].why, ['rough seas']);
  const old = seaOf('big-sur-coast', feeds('big-sur-coast', {alertH: 30}));
  assert.equal(old.advisories_checked, false);
  assert.deepEqual(calls(old, 'small_boat'), [['2026-12-08', 'no-call'], ['2026-12-09', 'no-call']]);
  assert.match(old.departures[0].calls.small_boat[0].why.join(' '), /alert/i);
});

test('wave 2 rs: no call from another region\'s forecast or an unusable run; after the fishing hours today is day-over', () => {
  const other = seaOf('bodega-point-reyes', feeds('bodega-point-reyes', {regionId: 'morro-bay'}));
  assert.match(other.missing, /forecast locations do not match this regional release/);
  assert.ok(other.departures.every(d => d.missing && d.calls.small_boat.length === 0));
  const stale = seaOf('bodega-point-reyes', feeds('bodega-point-reyes', {ageH: 200}));
  assert.match(stale.missing, /too old or its run time cannot be read/);
  const evening = Date.parse('2026-12-09T03:30:00Z');   // 19:30 PST on 12-08
  const late = seaOf('bodega-point-reyes', feeds('bodega-point-reyes'), evening);
  assert.deepEqual(calls(late, 'small_boat'), [['2026-12-08', 'day-over'], ['2026-12-09', 'go']]);
  assert.deepEqual(late.departures[0].calls.small_boat[0].why, [DAY_OVER]);
});

test('wave 2 rs: only the admin door carries the sea, from the door\'s own feed reads; it names no fishing place', async () => {
  const f = feeds('morro-bay'), r = DOOR['morro-bay'];
  const urls = [];
  const serve = async url => { urls.push(url); return url === r.feed.intelligence_feed ? f.intel : url === r.feed.daily_feed ? f.daily : Promise.reject(Error('no feed')); };
  const plain = await door.fishBrainDoor('morro-bay', {feeds: serve, now: () => NOW});
  assert.ok(!('sea' in plain), 'the FB01 card\'s door has no sea block');
  const reads = urls.length;
  urls.length = 0;
  const admin = await door.fishBrainDoor('morro-bay', {feeds: serve, now: () => NOW, sea: true});
  assert.equal(urls.length, reads, 'no further feed read for the sea');
  assert.deepEqual(admin.sea, seaOf('morro-bay', f));
  assert.deepEqual(admin.sea.departures.map(d => [d.from, d.point.id]), [['Morro Bay', 'central'], ['Port San Luis · Avila Beach', 'avila']]);
  const said = JSON.stringify(admin.sea);
  assert.ok(GROUND_NAMES.length > 0 && GROUND_NAMES.every(name => !said.includes(name)), 'no reviewed ground is named');
});

test('wave 2 rs: a day with no rated forecast and a day under an advisory, in both orders; a known advisory with an old check stays in', () => {
  const day1 = HOURS.slice(0, 24), day2 = HOURS.slice(24);
  const one = (opts) => seaOf('bodega-point-reyes', feeds('bodega-point-reyes', opts)).departures[0].calls.small_boat.map(c => [c.date, c.call, c.why[0]]);
  assert.deepEqual(one({hours: day1, alerts: {PZZ570: [{event: 'Small Craft Advisory', ends: '2026-12-09T03:00:00Z'}]}}),
    [['2026-12-08', 'no-go', 'Small Craft Advisory'], ['2026-12-09', 'no-call', 'not enough forecast to rate the sea']]);
  assert.deepEqual(one({hours: day2, alerts: {PZZ570: [{event: 'Small Craft Advisory', onset: '2026-12-09T14:00:00Z', ends: '2026-12-10T03:00:00Z'}]}}),
    [['2026-12-08', 'no-call', 'not enough forecast to rate the sea'], ['2026-12-09', 'no-go', 'Small Craft Advisory']]);
  // The same days rated and unalerted are open: the advisory and the missing hours are what change the answer.
  assert.deepEqual(one({}).map(c => c[1]), ['go', 'go']);
  const old = seaOf('bodega-point-reyes', feeds('bodega-point-reyes', {alertH: 30, alerts: {PZZ570: [{event: 'Small Craft Advisory', ends: '2026-12-10T03:00:00Z'}]}}));
  assert.equal(old.advisories_checked, false);
  assert.deepEqual(old.departures[0].calls.small_boat.map(c => c.call), ['no-go', 'no-go'], 'an old check never turns a known advisory into a go');
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-rs-')), 'sea.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {SeaToday, SEA_COPY} from './web/admin/fish-brain-sea.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('wave 2 rs: the trip controls show the sea for the chosen way of fishing, with its scope and age', async () => {
  const m = await loadUi();
  const s = seaOf('bodega-point-reyes', feeds('bodega-point-reyes', {alerts: {PZZ570: [{event: 'Small Craft Advisory', ends: '2026-12-09T11:00:00Z'}]}}));
  const boat = text(m.render(m.h(m.SeaToday, {sea: s, mode: ''})));
  assert.match(boat, /Sea where a boat leaves from For your own boat/);
  assert.match(boat, /Bodega Bay \(Bodega outer coast\)/);
  assert.match(boat, /Today, Tue, Dec 8: Stay in — Small Craft Advisory/);
  assert.match(boat, /Tomorrow, Wed, Dec 9: Sea open — Bodega outer coast: bumpy 06:00-18:00/);
  assert.match(boat, /Forecast feed built 2026-12-08 13:00 UTC; model run 4 h old\. The sea where a boat leaves from.*not a trip call.*Early, unproven\./);
  const kayak = text(m.render(m.h(m.SeaToday, {sea: s, mode: 'kayak', modeLabel: 'kayak'})));
  assert.match(kayak, /For kayak\..*Today, Tue, Dec 8: Stay in — Small Craft Advisory.*Tomorrow, Wed, Dec 9: Not cleared — no checked safety limits for kayak or shore fishing yet, so this is not a go \(boat sea: sea open\)/);
  const spear = text(m.render(m.h(m.SeaToday, {sea: s, mode: 'spear', modeLabel: 'spearfishing or freediving'})));
  assert.match(spear, /Not cleared : no checked safety limits for spearfishing or freediving yet/);
  assert.match(spear, /Today, Tue, Dec 8: Not cleared \(boat sea: stay in\).*Tomorrow, Wed, Dec 9: Not cleared \(boat sea: sea open\)/);
  assert.doesNotMatch(spear, /: Sea open/, 'spearfishing never reads as open');
  const fallback = text(m.render(m.h(m.SeaToday, {sea: seaOf('big-sur-coast', feeds('big-sur-coast')), mode: ''})));
  assert.match(fallback, /Big Sur north outer coast \(no reviewed home port here, so the area's own forecast point stands in for the harbor\)/);
  const none = text(m.render(m.h(m.SeaToday, {sea: seaOf('big-sur-coast', null), mode: 'private_boat', modeLabel: 'own or private boat'})));
  assert.match(none, /No sea call : no readable forecast feed for Big Sur outer coast/);
  assert.doesNotMatch(none, /Sea open|Stay in/);
  const old = text(m.render(m.h(m.SeaToday, {sea: seaOf('big-sur-coast', feeds('big-sur-coast', {alertH: 30})), mode: ''})));
  assert.match(old, /The NWS alert check is missing or old, so nothing here is a go\./);
  // The trip controls mount the block with the door row's sea and the chosen way of fishing.
  const trip = readFileSync(new URL('../web/admin/fish-brain-trip.tsx', import.meta.url), 'utf8');
  assert.match(trip, /\{row\?\.sea \? <SeaToday sea=\{row\.sea\} old=\{!door\.seaFresh\} mode=\{mode\} modeLabel=\{m\?\.label\} \/> : null\}/);
  // A door read out of date (wave 2 ad review RETURN at c88dac66): no call and no Today or Tomorrow.
  const stale = text(m.render(m.h(m.SeaToday, {sea: seaOf('big-sur-coast', feeds('big-sur-coast')), old: true, mode: ''})));
  assert.match(stale, /The sea reading is out of date \(a fishing block ended, or it is over 15 minutes old\), so it is not shown: reading the sea again/);
  assert.doesNotMatch(stale, /Today|Tomorrow|Sea open|Stay in/);
});
