// Fish Brain wave 2 ad (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice ad): one line per day for the chosen area,
// fish and way of fishing (web/admin/fish-brain-area-day.tsx), from the real rules block (server/advisor/fish-brain-area-
// rules.ts areaRules on a test table) and the real sea block (server/advisor/fish-brain-sea.ts regionSea on test feeds).
// Contracts (DESIGN-BRAIN step 2 order, step 4 "a daily result for every region/target/mode", step 5 "a veto leads with
// the failed check"): (1) a closure leads even under a sea advisory; a sea every departure stays in leads over rules that
// are unconfirmed; rules and sea both passing read "No trip call" with the catalog's reason, never a go; (2) the way of
// fishing picks its own rows and its own sea (shore and kayak cannot be cleared on boat seas, the charter captain decides,
// spearfishing has no limits); (3) a missing check is "Can't tell", never "No trip call": rules loading, failed, no row,
// no reading for the day; a sea feed missing or an old alert check under an open sea; a sea read out of date or for
// another day than the rules (review RETURN at c88dac66); (4) one harbor open and another staying in is not a skip and
// names both; a harbor not read beside one staying in is can't tell, never a skip (RETURN at c88dac66); after the fishing
// hours today is day over; (5) the page shows the lines above
// the blocks they come from, once per area read, and the month never decides the line. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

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
const {areaRules} = await import('../server/advisor/fish-brain-area-rules.ts');
const {NO_THRESHOLDS} = await import('../server/advisor/score/safety.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const NOW = Date.parse('2026-12-08T17:00:00Z');   // 09:00 PST: the area's dates are 12-08 and 12-09
const iso = hoursAgo => new Date(NOW - hoursAgo * 3_600_000).toISOString();
const HOURS = Array.from({length: 48}, (_, h) => Date.parse('2026-12-08T08:00:00Z') / 1000 + h * 3600);
const series = values => ({hourly_units: {time: 'unixtime', ...Object.fromEntries(Object.keys(values).map(k => [k, /direction/.test(k) ? '°' : /period/.test(k) ? 's' : /height/.test(k) ? 'ft' : 'kn']))},
  hourly: {time: HOURS, ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, HOURS.map(() => v)]))}});
const CALM = {wind: {wind_speed_10m: 6, wind_gusts_10m: 9, wind_direction_10m: 300}, wave: {wave_height: 2, wave_period: 10, wind_wave_height: 0.3, wind_wave_period: 4, swell_wave_height: 2, swell_wave_period: 10}};
/** One region's published feeds (as tests/test_fish_brain_region_sea.mjs): every point the same calm sea, an alert check per zone. */
function feeds(id, {alertH = 1, alerts = {}} = {}) {
  const rel = RELEASES[id];
  const run = {last_run_initialisation_time: NOW / 1000 - 4 * 3600};
  const zones = [...new Set(Object.values(rel.marine_zones))];
  return {
    intel: {region_id: id, completed_at: iso(4), forecast: {requested_points: rel.forecast_points.map(p => [p.id, p.latitude, p.longitude]),
      models: {gfs_global: {meta: run, data: rel.forecast_points.map(() => series(CALM.wind))}, ncep_gfswave016: {meta: run, data: rel.forecast_points.map(() => series(CALM.wave))}}}},
    daily: {schema_version: 1, region_id: id, generated_at: iso(1), reports: [], health: {}, catch_probability: null, bite_score: null,
      sources: Object.fromEntries(zones.map(z => [`alerts-${z}`, {status: 'ok', checked_at: iso(alertH), data: {alerts: alerts[z] ?? []}}]))},
  };
}
const DOOR = Object.fromEntries(door.DOOR_REGIONS.map(r => [r.id, r]));
const seaOf = (id, f, now = NOW) => sea.regionSea({regionId: id, regionName: DOOR[id].name, fallback: DOOR[id].forecast_point, release: RELEASES[DOOR[id].feed.region_id],
  intel: f?.intel ?? null, daily: f?.daily ?? null, date: new Date(now - 8 * 3_600_000).toISOString().slice(0, 10), now});
/** Every zone of a region under one advisory through 12-10. */
const advisory = id => ({alerts: Object.fromEntries([...new Set(Object.values(RELEASES[id].marine_zones))].map(z => [z, [{event: 'Small Craft Advisory', ends: '2026-12-10T08:00:00Z'}]]))});

const COLS = 'id,region,jurisdiction,species_key,species_label,season_open,season_close,bag_limit,area_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at';
async function rulesBlock(t, list, now = NOW) {
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  const put = sql.prepare(`INSERT INTO advisor_rules(${COLS}) VALUES(${COLS.split(',').map(() => '?').join(',')})`);
  list.forEach((r, i) => put.run(`r${i}`, '*', 'california-central', r.species, r.label ?? r.species, r.open ?? null, r.close ?? null, 5, r.notes ?? null,
    'test', 'https://example.org', '2026-12-01T00:00:00Z', '2027-06-30', r.status ?? 'active', 'test', '2026-12-01T00:00:00Z'));
  return areaRules(db, 'morro-bay', now, ['cabezon', 'lingcod', 'halibut', 'bonito']);
}
// Cabezon: a boat row closed on 12-08 and open from 12-09, beside an open shore and pier row. Lingcod: one open row for
// every way. Halibut: a boat-only row. Bonito: a row in review (unconfirmed every day).
const ROWS = [
  {species: 'cabezon', label: 'a boat', open: '12-09', close: '12-31', notes: 'Mode: boat.'}, {species: 'cabezon', label: 'b shore', notes: 'Mode: shore, pier.'},
  {species: 'lingcod', notes: 'Mode: all.'}, {species: 'halibut', notes: 'Mode: boat.'}, {species: 'bonito', status: 'review'},
];
const NAMES = {cabezon: 'Cabezon', lingcod: 'Lingcod', halibut: 'California halibut', bonito: 'Pacific bonito'};
const SUPPORT = {support: 'seasonal-card', why: 'drivers only, no trip call yet'};

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-ad-')), 'ad.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {areaDay, AreaDayLines, AREA_DAY_COPY} from './web/admin/fish-brain-area-day.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const ready = rules => ({region: 'morro-bay', rules, state: 'ready'});
const day = (m, {rules, s, target, mode, read = ready(rules), seaOld}) => m.areaDay({areaName: 'Morro Bay & Avila', target, targetName: NAMES[target], mode, read, sea: s, seaOld, support: SUPPORT});
const brief = rows => rows.map(r => [r.date, r.decision, r.headline]);

dbTest('wave 2 ad: a closure leads, then a sea that stays in, then an unconfirmed rule; both passing is no trip call, never a go', async t => {
  const m = await loadUi();
  const rules = await rulesBlock(t, ROWS);
  assert.deepEqual(rules.dates, ['2026-12-08', '2026-12-09']);
  const calm = seaOf('morro-bay', feeds('morro-bay')), rough = seaOf('morro-bay', feeds('morro-bay', advisory('morro-bay')));
  assert.deepEqual(calm.departures.map(d => d.calls.small_boat.map(c => c.call)), [['go', 'go'], ['go', 'go']]);
  assert.deepEqual(rough.departures.map(d => d.calls.small_boat.map(c => c.call)), [['no-go', 'no-go'], ['no-go', 'no-go']]);
  // Cabezon from a boat: closed today, open tomorrow. Under the advisory the closure still leads today, the sea tomorrow.
  const under = day(m, {rules, s: rough, target: 'cabezon', mode: 'private_boat'});
  assert.deepEqual(brief(under), [['2026-12-08', 'do-not-target', 'Skip'], ['2026-12-09', 'skip', 'Skip']]);
  assert.match(under[0].reasons[0], /^Cabezon from a boat is closed in the Morro Bay & Avila rules table$/);
  assert.match(under[0].reasons[1], /^Stay in from Morro Bay and Port San Luis · Avila Beach \(Small Craft Advisory\)$/);
  assert.deepEqual([under[1].reasons[0].slice(0, 13), under[1].reasons[1]], ['Stay in from ', 'Cabezon from a boat is open in the rules table']);
  // Calm: closed today; tomorrow rules and sea pass, so no trip call with the catalog's reason.
  const calmDays = day(m, {rules, s: calm, target: 'cabezon', mode: 'private_boat'});
  assert.deepEqual(brief(calmDays), [['2026-12-08', 'do-not-target', 'Skip'], ['2026-12-09', 'no-call', 'No trip call']]);
  assert.deepEqual(calmDays[1].reasons, ['Cabezon from a boat is open in the rules table', 'Sea open from Morro Bay and Port San Luis · Avila Beach', 'Drivers only, no trip call yet']);
  // A rule in review: the sea that stays in leads; on a calm sea the unconfirmed rule leads.
  const bonRough = day(m, {rules, s: rough, target: 'bonito', mode: 'private_boat'});
  assert.deepEqual(bonRough.map(r => r.decision), ['skip', 'skip']);
  assert.match(bonRough[0].reasons[1], /^Pacific bonito from a boat is unconfirmed in the rules table \(a row in review or rows that disagree\): check the current CDFW rules$/);
  const bonCalm = day(m, {rules, s: calm, target: 'bonito', mode: 'private_boat'});
  assert.deepEqual(bonCalm.map(r => [r.decision, r.headline, r.reasons[0].slice(0, 30)]), [['cannot-recommend', 'Can’t tell', 'Pacific bonito from a boat is '], ['cannot-recommend', 'Can’t tell', 'Pacific bonito from a boat is ']]);
  // No combination of these blocks reads go.
  for (const s of [calm, rough]) for (const target of Object.keys(NAMES)) for (const mode of ['private_boat', 'charter', 'kayak', 'shore', 'pier', 'spear']) {
    for (const r of day(m, {rules, s, target, mode})) assert.ok(r.decision !== 'go' && !/^Go/.test(r.headline) && r.tone !== 'is-go', `${target} ${mode}`);
  }
});

dbTest('wave 2 ad: each way of fishing reads its own rows and its own sea', async t => {
  const m = await loadUi();
  const rules = await rulesBlock(t, ROWS);
  const calm = seaOf('morro-bay', feeds('morro-bay')), rough = seaOf('morro-bay', feeds('morro-bay', advisory('morro-bay')));
  // Shore: the shore row is open both days (the boat closure is not its row), but boat seas never clear a beach.
  const shore = day(m, {rules, s: calm, target: 'cabezon', mode: 'shore'});
  assert.deepEqual(shore.map(r => r.decision), ['cannot-recommend', 'cannot-recommend']);
  assert.deepEqual(shore[0].reasons.length, 2);
  assert.equal(shore[0].reasons[0], NO_THRESHOLDS[0].toUpperCase() + NO_THRESHOLDS.slice(1));
  assert.equal(shore[0].reasons[1], 'Cabezon from shore is open in the rules table');
  // An advisory is not a beach veto here: shore stays can't tell (never a skip from boat seas).
  assert.deepEqual(day(m, {rules, s: rough, target: 'cabezon', mode: 'pier'}).map(r => r.decision), ['cannot-recommend', 'cannot-recommend']);
  // Kayak: the boat rows; a boat stay-in is a kayak stay-in, a calm boat sea does not clear a kayak.
  assert.deepEqual(day(m, {rules, s: rough, target: 'lingcod', mode: 'kayak'}).map(r => r.decision), ['skip', 'skip']);
  const kayak = day(m, {rules, s: calm, target: 'lingcod', mode: 'kayak'});
  assert.deepEqual(kayak.map(r => r.decision), ['cannot-recommend', 'cannot-recommend']);
  assert.equal(kayak[0].reasons[1], 'Lingcod from a boat is open in the rules table');
  // Charter: the captain decides; with the rules open that is no trip call, naming the boat sea.
  const charter = day(m, {rules, s: rough, target: 'lingcod', mode: 'charter'});
  assert.deepEqual(charter.map(r => r.decision), ['no-call', 'no-call']);
  assert.match(charter[0].reasons[1], /^The captain decides \(boat sea from the harbor: Morro Bay stay in, Port San Luis · Avila Beach stay in\)$/);
  // Spearfishing (wave 2 sp): the diving and spearfishing rows. Cabezon has none here, so it is said; lingcod's "Mode: all"
  // row binds a diver and is open, and the sea still cannot clear a dive (no checked limits).
  const spear = day(m, {rules, s: calm, target: 'cabezon', mode: 'spear'});
  assert.deepEqual(spear.map(r => r.decision), ['cannot-recommend', 'cannot-recommend']);
  assert.equal(spear[0].reasons[0], 'The Morro Bay & Avila rules table has no Cabezon row for fishing by diving or spearfishing: check the current CDFW rules');
  assert.equal(spear[0].reasons[1], sea.SPEAR_NOT_CLEARED[0].toUpperCase() + sea.SPEAR_NOT_CLEARED.slice(1));
  const dive = day(m, {rules, s: calm, target: 'lingcod', mode: 'spear'});
  assert.deepEqual(dive.map(r => r.decision), ['cannot-recommend', 'cannot-recommend']);
  assert.deepEqual(dive[0].reasons, [sea.SPEAR_NOT_CLEARED[0].toUpperCase() + sea.SPEAR_NOT_CLEARED.slice(1), 'Lingcod by diving or spearfishing is open in the rules table']);
  // A boat-only fish from a pier: no row of its own.
  assert.match(day(m, {rules, s: calm, target: 'halibut', mode: 'pier'})[0].reasons[0],
    /^The Morro Bay & Avila rules table has no California halibut row for fishing from a pier: check the current CDFW rules$/);
});

dbTest('wave 2 ad: a missing check is can\'t tell, never no trip call', async t => {
  const m = await loadUi();
  const rules = await rulesBlock(t, ROWS);
  const calm = seaOf('morro-bay', feeds('morro-bay')), rough = seaOf('morro-bay', feeds('morro-bay', advisory('morro-bay')));
  const can = rows => rows.map(r => r.decision);
  // Rules: loading, failed, a block for a day already over (useAreaRules, wave 2 ar midnight), no table, another day's reading.
  for (const [read, said] of [[{region: 'morro-bay', rules: null, state: 'loading'}, 'The rules table is still loading'],
    [{region: 'morro-bay', rules: null, state: 'failed'}, 'The rules table reading did not load'],
    [{region: 'morro-bay', rules: null, state: 'stale'}, 'The rules reading was for another day: reading the rules table again'],
    [ready({...rules, targets: null, missing: 'the rules table could not be read'}), 'No rules reading (the rules table could not be read)']]) {
    const x = day(m, {rules, s: calm, target: 'lingcod', mode: 'private_boat', read});
    assert.deepEqual(can(x), ['cannot-recommend', 'cannot-recommend'], said);
    assert.equal(x[0].reasons[0], said, 'the unread rules lead');
    // A known stay-in still decides the day when the rules are unread: the sea leads, the unread rules follow.
    const under = day(m, {rules, s: rough, target: 'lingcod', mode: 'private_boat', read});
    assert.deepEqual(can(under), ['skip', 'skip'], `${said} under an advisory`);
    assert.deepEqual([under[0].reasons[0].slice(0, 13), under[0].reasons[1]], ['Stay in from ', said]);
  }
  // Rules read for 12-09 (the area's today) beside a sea read for 12-08: the rules' days, and the sea is out of date
  // (review RETURN at c88dac66: an old sea never labels or decides a day).
  const later = await rulesBlock(t, ROWS, Date.parse('2026-12-09T17:00:00Z'));   // 12-09 and 12-10
  for (const s of [calm, rough]) {
    const shifted = day(m, {rules: later, s, target: 'lingcod', mode: 'private_boat'});
    assert.deepEqual(brief(shifted), [['2026-12-09', 'cannot-recommend', 'Can’t tell'], ['2026-12-10', 'cannot-recommend', 'Can’t tell']]);
    assert.deepEqual(shifted[0].reasons, [m.AREA_DAY_COPY.seaOld[0].toUpperCase() + m.AREA_DAY_COPY.seaOld.slice(1), 'Lingcod from a boat is open in the rules table']);
  }
  // The trip's door read out of date (seaOld): an old stay-in or an old open sea decides nothing; a closure still leads.
  for (const s of [calm, rough]) {
    assert.deepEqual(day(m, {rules, s, target: 'lingcod', mode: 'private_boat', seaOld: true}).map(r => r.decision), ['cannot-recommend', 'cannot-recommend']);
    assert.deepEqual(brief(day(m, {rules, s, target: 'cabezon', mode: 'private_boat', seaOld: true})),
      [['2026-12-08', 'do-not-target', 'Skip'], ['2026-12-09', 'cannot-recommend', 'Can’t tell']]);
  }
  // Neither block current (the rules re-read after midnight, the sea old): no day at all, and the lines say so.
  const blank = day(m, {rules, s: calm, target: 'lingcod', mode: 'private_boat', seaOld: true, read: {region: 'morro-bay', rules: null, state: 'loading'}});
  assert.deepEqual(blank, []);
  assert.match(text(m.render(m.h(m.AreaDayLines, {rows: blank}))), /This area, today and tomorrow No line yet: neither the rules table nor the sea has a current reading for the area[’']s today\. Reading them again\./);
  // A current sea with the rules not read yet gives the sea's days.
  assert.deepEqual(brief(day(m, {rules, s: rough, target: 'lingcod', mode: 'private_boat', read: {region: 'morro-bay', rules: null, state: 'loading'}})),
    [['2026-12-08', 'skip', 'Skip'], ['2026-12-09', 'skip', 'Skip']]);
  // Sea: no feed, no sea block, an old alert check under an open sea (a known advisory with an old check still stays in).
  const none = day(m, {rules, s: seaOf('morro-bay', null), target: 'lingcod', mode: 'private_boat'});
  assert.deepEqual(can(none), ['cannot-recommend', 'cannot-recommend']);
  assert.match(none[0].reasons[0], /^No readable forecast feed for Morro Bay/);
  // A known closure still decides the day when the sea is unread: the closure leads, the unread sea follows.
  const closedNone = day(m, {rules, s: seaOf('morro-bay', null), target: 'cabezon', mode: 'private_boat'});
  assert.deepEqual(brief(closedNone), [['2026-12-08', 'do-not-target', 'Skip'], ['2026-12-09', 'cannot-recommend', 'Can’t tell']]);
  assert.equal(closedNone[0].reasons[0], 'Cabezon from a boat is closed in the Morro Bay & Avila rules table');
  assert.match(closedNone[0].reasons[1], /^No readable forecast feed for Morro Bay/);
  assert.deepEqual([closedNone[1].reasons[0].slice(0, 26), closedNone[1].reasons[1]], ['No readable forecast feed ', 'Cabezon from a boat is open in the rules table']);
  const noBlock = day(m, {rules, s: null, target: 'lingcod', mode: 'private_boat'});
  assert.deepEqual(brief(noBlock), [['2026-12-08', 'cannot-recommend', 'Can’t tell'], ['2026-12-09', 'cannot-recommend', 'Can’t tell']], 'the rules block\'s dates');
  assert.equal(noBlock[0].reasons[0], 'No sea reading for this area');
  const old = day(m, {rules, s: seaOf('morro-bay', feeds('morro-bay', {alertH: 30})), target: 'lingcod', mode: 'private_boat'});
  assert.deepEqual(can(old), ['cannot-recommend', 'cannot-recommend']);
  assert.equal(old[0].reasons[0], 'The marine alert check is unavailable');
  // A block that says go but whose alert check is not current is never taken as open.
  const unchecked = day(m, {rules, s: {...calm, advisories_checked: false}, target: 'lingcod', mode: 'private_boat'});
  assert.deepEqual(can(unchecked), ['cannot-recommend', 'cannot-recommend']);
  assert.equal(unchecked[0].reasons[0], 'The NWS alert check is missing or old');
  const oldRough = day(m, {rules, s: seaOf('morro-bay', feeds('morro-bay', {alertH: 30, ...advisory('morro-bay')})), target: 'lingcod', mode: 'private_boat'});
  assert.deepEqual(can(oldRough), ['skip', 'skip']);
  // An unknown way of fishing has no sea reading.
  assert.equal(day(m, {rules, s: calm, target: 'lingcod', mode: 'drone'})[0].reasons[0], 'No sea reading for this way of fishing');
});

dbTest('wave 2 ad: one harbor open and another staying in is not a skip; after the fishing hours today is day over', async t => {
  const m = await loadUi();
  const rules = await rulesBlock(t, ROWS);
  const calm = seaOf('morro-bay', feeds('morro-bay')), rough = seaOf('morro-bay', feeds('morro-bay', advisory('morro-bay')));
  // The real blocks, with Port San Luis's departure taken from the advisory run (either order of the two harbors).
  for (const order of [[0, 1], [1, 0]]) {
    const mixed = {...calm, departures: order.map(i => i === 1 ? rough.departures[1] : calm.departures[0])};
    const x = day(m, {rules, s: mixed, target: 'lingcod', mode: 'private_boat'});
    assert.deepEqual(x.map(r => r.decision), ['no-call', 'no-call'], String(order));
    assert.equal(x[0].reasons[1], 'Sea open from Morro Bay; stay in from Port San Luis · Avila Beach');
  }
  // A departure with no forecast of its own, or no call for the day, is unread, never left out: beside a stay-in the area
  // can't tell (review RETURN at c88dac66), in either order; beside an open harbor it is named, and it is still no trip call.
  const noPoint = {...calm.departures[0], calls: {...calm.departures[0].calls}, missing: 'no point'};
  for (const departures of [[noPoint, rough.departures[1]], [rough.departures[1], noPoint]]) {
    const lost = day(m, {rules, s: {...rough, departures}, target: 'lingcod', mode: 'private_boat'});
    assert.deepEqual(lost.map(r => r.decision), ['cannot-recommend', 'cannot-recommend']);
    assert.equal(lost[0].reasons[0], 'Stay in from Port San Luis · Avila Beach; no sea reading from Morro Bay (no point)');
  }
  const noToday = {...rough.departures[0], calls: {...rough.departures[0].calls, small_boat: rough.departures[0].calls.small_boat.filter(c => c.date !== '2026-12-08')}};
  for (const departures of [[noToday, rough.departures[1]], [rough.departures[1], noToday]]) {
    const gap = day(m, {rules, s: {...rough, departures}, target: 'lingcod', mode: 'private_boat'});
    assert.deepEqual(gap.map(r => r.decision), ['cannot-recommend', 'skip'], 'the day with a call from every harbor still stays in');
    assert.equal(gap[0].reasons[0], 'Stay in from Port San Luis · Avila Beach; no sea reading from Morro Bay (no sea call for this day)');
  }
  const halfOpen = day(m, {rules, s: {...calm, departures: [calm.departures[0], {...calm.departures[1], missing: 'no point'}]}, target: 'lingcod', mode: 'private_boat'});
  assert.deepEqual(halfOpen.map(r => r.decision), ['no-call', 'no-call']);
  assert.equal(halfOpen[0].reasons[1], 'Sea open from Morro Bay; no sea reading from Port San Luis · Avila Beach (no point)');
  const allLost = day(m, {rules, s: {...rough, departures: rough.departures.map(d => ({...d, missing: 'no point'}))}, target: 'lingcod', mode: 'private_boat'});
  assert.deepEqual(allLost.map(r => r.decision), ['cannot-recommend', 'cannot-recommend']);
  assert.equal(allLost[0].reasons[0], 'No sea reading from Morro Bay (no point) and Port San Luis · Avila Beach (no point)');
  // A known closure still leads over an unread harbor.
  assert.equal(day(m, {rules, s: {...rough, departures: [noPoint, rough.departures[1]]}, target: 'cabezon', mode: 'private_boat'})[0].decision, 'do-not-target');
  const evening = Date.parse('2026-12-09T03:30:00Z');   // 19:30 PST on 12-08
  const late = seaOf('morro-bay', feeds('morro-bay'), evening);
  const x = day(m, {rules, s: late, target: 'lingcod', mode: 'private_boat'});
  assert.deepEqual(brief(x), [['2026-12-08', 'day-over', 'Day over'], ['2026-12-09', 'no-call', 'No trip call']]);
  assert.equal(x[0].reasons[0], 'The day is over');
});

dbTest('wave 2 ad: the trip controls show the day lines above their blocks, from one rules read; the month never decides', async t => {
  const m = await loadUi();
  const rules = await rulesBlock(t, ROWS);
  const rows = day(m, {rules, s: seaOf('morro-bay', feeds('morro-bay')), target: 'cabezon', mode: 'private_boat'});
  const html = text(m.render(m.h(m.AreaDayLines, {rows, fit: {band: null, said: 'no RecFIN month band for this way'}})));
  assert.match(html, /This area, today and tomorrow Today, Tue, Dec 8: Skip — Cabezon from a boat is closed in the Morro Bay & Avila rules table\. Sea open from Morro Bay and Port San Luis · Avila Beach\. Tomorrow, Wed, Dec 9: No trip call — Cabezon from a boat is open in the rules table\. Sea open from .*\. Drivers only, no trip call yet\./);
  assert.match(html, /Usual month \(RecFIN\): not rated, for the whole district \(more below\)\. The month never decides this line\./);
  assert.match(html, /Area-wide, from the blocks below: a closure leads, then the sea where a boat leaves from, then any check that could not be made\. It names no place, so it is never a go\. Early, unproven\./);
  // The same rows under a favorable month: identical decisions (the band is shown, never used).
  assert.match(text(m.render(m.h(m.AreaDayLines, {rows, fit: {band: 'favorable', said: 'x'}}))), /Usual month \(RecFIN\): favorable,/);
  const src = readFileSync(new URL('../web/admin/fish-brain-trip.tsx', import.meta.url), 'utf8');
  assert.match(src, /const rulesRead = useAreaRules\(region, Boolean\(t\) && !general\);/);
  assert.match(src, /\{days \? <AreaDayLines rows=\{days\} fit=\{choice\?\.fit\} \/> : null\}\n\s*\{row\?\.sea \? <SeaToday sea=\{row\.sea\} old=\{!door\.seaFresh\} /);
  assert.match(src, /const door = useDoor\(region\);/);
  assert.match(src, /sea: row\?\.sea \?\? null, seaOld: !door\.seaFresh, support: choice\}/);
  assert.match(src, /\{t && !general \? <AreaRulesToday read=\{rulesRead\} /);
  assert.equal(src.match(/useAreaRules\(/g).length, 1, 'one rules read per area');
  assert.doesNotMatch(readFileSync(new URL('../web/admin/fish-brain-area-day.tsx', import.meta.url), 'utf8'), /fetch\(|Date\.now\(/);
});
