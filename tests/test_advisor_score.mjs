// Fishing-friend "best bets" engine, slice 1 (server/advisor/score/best-bets.ts, issue #3845):
// conditions fit from the advisor's one comfort model per 3-hour block at each public ground's
// nearest coastal forecast point, habitat fit from the mapped reef targets, gates for Rough and
// boating advisories, stale forecasts never ranked, and no coordinate in the output.
// Synthetic forecast feeds, values invented; the region, allowlist, charter grounds and atlas are
// the repository's own reviewed files. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
const {buildScores, bestBets, reefGrounds, habitatFit, nearestPoint, alertCheckCurrent, ALERT_CHECK_MAX_HOURS, WEIGHTS_V1, BLOCKS} = await import('../server/advisor/score/best-bets.ts');
const {COORDINATE} = await import('../server/advisor/answers/advice.ts');

const REGION = REGIONS['morro-bay'];
const PUBLIC = read('../catalog/advisor/public-grounds.json').regions['morro-bay'];
const CHARTER = read('../dist/data/charter-grounds.json').grounds;
const TARGETS = read('../dist/data/atlas.json').targets;
const GROUNDS = reefGrounds(REGION, PUBLIC, CHARTER);
const DATE = '2026-09-28', NEXT = '2026-09-29';               // PDT: UTC-7
const NOW = Date.parse('2026-09-28T12:00:00Z');                 // 05:00 local, before the first block
const POINTS = REGION.forecast_points.map(p => p.id);
const CALM = {wind_speed_10m: 6, wind_gusts_10m: 9, wind_direction_10m: 315, ecmwf_wind: 6, ecmwf_gust: 9, wave_height: 2, wave_period: 10, wind_wave_height: 0.3,
  wind_wave_period: 4, swell_wave_height: 2, swell_wave_period: 10, swell_wave_direction: 300, secondary_swell_wave_height: 0.5, secondary_swell_wave_direction: 200, wam: 2};
const ROUGH = {wind_speed_10m: 30, wind_gusts_10m: 38, ecmwf_wind: 30, ecmwf_gust: 38, wave_height: 12, wam: 12, wind_wave_height: 6, wind_wave_period: 5};
const UNIT = k => /direction/.test(k) ? '°' : /period/.test(k) ? 's' : /height/.test(k) ? 'ft' : 'kn';
const HOURS = Array.from({length: 24 * 4}, (_, i) => Date.parse('2026-09-28T00:00:00Z') / 1000 + i * 3600);
const at = (date, h) => Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), h + 7) / 1000;

/** An intelligence feed whose every hour at every point reads CALM plus `by(pointId, t)`; `ageH` is each run's age at NOW. */
function feed({by = () => ({}), ageH = 4} = {}) {
  const series = (keys, point) => ({hourly_units: {time: 'unixtime', ...Object.fromEntries(keys.map(([k]) => [k, UNIT(k)]))},
    hourly: {time: HOURS, ...Object.fromEntries(keys.map(([k, src]) => [k, HOURS.map(t => ({...CALM, ...by(point, t)})[src ?? k])]))}});
  const model = keys => ({meta: {last_run_initialisation_time: NOW / 1000 - ageH * 3600}, data: POINTS.map(p => series(keys, p))});
  const wave = ['wave_height', 'wave_period', 'wind_wave_height', 'wind_wave_period', 'swell_wave_height', 'swell_wave_period', 'swell_wave_direction',
    'secondary_swell_wave_height', 'secondary_swell_wave_direction'].map(k => [k]);
  return {region_id: 'morro-bay', completed_at: new Date(NOW - 3600000).toISOString(), forecast: {requested_points: REGION.forecast_points.map(p => [p.id, p.latitude, p.longitude]), models: {
    gfs_global: model([['wind_speed_10m'], ['wind_gusts_10m'], ['wind_direction_10m']]), ncep_gfswave016: model(wave),
    ecmwf_ifs025: model([['wind_speed_10m', 'ecmwf_wind'], ['wind_gusts_10m', 'ecmwf_gust']]), ecmwf_wam: model([['wave_height', 'wam']]),
  }}};
}
/** A daily feed with a complete alert check for both zones; `alerts` go to the coastal zone. */
const daily = (alerts = []) => ({sources: Object.fromEntries(Object.values(REGION.marine_zones).map((z, i) =>
  [`alerts-${z}`, {status: 'ok', checked_at: new Date(NOW - 1800000).toISOString(), data: {alerts: i === 0 ? alerts : []}}]))});
const build = (opts = {}, extra = {}) => buildScores({region: REGION, intel: feed(opts), daily: daily(), grounds: GROUNDS, targets: TARGETS, dates: [DATE, NEXT], now: NOW, ...extra});
const row = (file, area, date, block) => file.rows.find(r => r.area === area && r.date === date && r.block === block);
const H = Object.fromEntries(GROUNDS.map(g => [g.name, habitatFit(g, TARGETS).value]));

test('the two allowlisted reef grounds map to their nearest coastal forecast point; offshore points are never used', () => {
  assert.deepEqual(GROUNDS.map(g => [g.name, g.point]), [['Diablo coast', 'avila'], ['Morro Bay coast', 'central']]);
  // On top of an offshore point: still the nearest coastal one.
  assert.equal(nearestPoint(REGION, 35.3, -121.5), 'north');
  assert.equal(nearestPoint({...REGION, forecast_points: REGION.forecast_points.filter(p => p.offshore)}, 35.3, -121.5), null);
  // A ground missing from the charter list, or not a reef ground, is dropped; nothing is invented.
  assert.deepEqual(reefGrounds(REGION, [...PUBLIC, {name: 'Nowhere', charter_ground_id: 'CHARTER-NONE', species: ['lingcod']}], CHARTER).length, 2);
  assert.deepEqual(reefGrounds(REGION, [{...PUBLIC[0], species: ['halibut']}], CHARTER), []);
});

test('habitat fit is the mean of the three best mapped terrain scores, and says it is structure, not fish', () => {
  const g = {name: 'X', ground_id: 'X', point: 'central', target_ids: ['a', 'b', 'c', 'd', 'missing']};
  const t = [{id: 'a', habitat_score: 90, habitat_grade: 'A', confidence: 'Moderate'}, {id: 'b', habitat_score: 80, confidence: 'Moderate'},
    {id: 'c', habitat_score: 70, confidence: 'Moderate'}, {id: 'd', habitat_score: 10, confidence: 'Lower'}];
  assert.deepEqual(habitatFit(g, t), {value: 0.8, evidence: 'Moderate', reasons: ['4 mapped reef search targets, best terrain grade A', 'terrain grade measures structure, not fish']});
  assert.equal(habitatFit(g, [t[0], t[1], {...t[2], confidence: 'Lower'}]).evidence, 'Low');
  assert.deepEqual(habitatFit({...g, target_ids: []}, t), {value: null, evidence: 'Insufficient', reasons: ['no graded reef targets mapped here']});
  // The repository's grounds: every one has graded targets.
  assert.ok(Object.values(H).every(v => v > 0.5 && v <= 1), JSON.stringify(H));
});

test('a calm forecast opens every block and ranks by conditions then habitat; the best bets follow habitat on equal conditions', () => {
  const file = build();
  assert.equal(file.rows.length, GROUNDS.length * BLOCKS.length * 2);
  assert.ok(file.rows.every(r => r.gate === 'pass' && r.conditions.comfort === 'comfortable' && r.conditions.value === 1 && r.conditions.evidence === 'Moderate'));
  const r = row(file, 'Diablo coast', DATE, 'morning');
  assert.equal(r.rank, Math.round((WEIGHTS_V1.conditions + WEIGHTS_V1.habitat * H['Diablo coast']) * 1000) / 1000);
  const top = bestBets(file, {n: 3});
  const byHabitat = Object.entries(H).sort((a, b) => b[1] - a[1]).map(([n]) => n);
  assert.deepEqual(top.map(t => [t.area, t.date, t.block]), [[byHabitat[0], DATE, 'morning'], [byHabitat[0], DATE, 'midday'], [byHabitat[0], DATE, 'afternoon']]);
  assert.deepEqual(bestBets(file, {dates: [NEXT], n: 1}).map(t => t.date), [NEXT]);
  assert.equal(file.weights_version, 'v1');
  assert.ok(file.limitations.includes('no recent catch evidence yet'));
});

test('a Rough afternoon at the southern point closes those grounds for that block only; best bets skip closed rows', () => {
  const rough = (p, t) => p === 'avila' && [12, 13, 14].some(h => at(DATE, h) === t) ? ROUGH : {};
  const file = build({by: rough});
  const r = row(file, 'Diablo coast', DATE, 'afternoon');
  assert.deepEqual([r.gate, r.rank, r.conditions.comfort], ['rough', null, 'rough']);
  assert.equal(row(file, 'Diablo coast', DATE, 'midday').gate, 'pass');
  assert.equal(row(file, 'Morro Bay coast', DATE, 'afternoon').gate, 'pass');
  assert.ok(bestBets(file, {n: 50}).every(r => r.gate === 'pass' && r.rank !== null));
  // Bumpy beats nothing but loses to Comfortable: a choppy morning at the north ground ranks below calm grounds.
  const bumpy = build({by: (p, t) => p === 'central' && [6, 7, 8].some(h => at(DATE, h) === t) ? {wind_speed_10m: 16, ecmwf_wind: 16, wind_gusts_10m: 20, ecmwf_gust: 20} : {}});
  const m = row(bumpy, 'Morro Bay coast', DATE, 'morning');
  assert.ok(m.conditions.value < 1 && m.rank < row(bumpy, 'Diablo coast', DATE, 'morning').rank, JSON.stringify(m.conditions));
});

test('a small craft advisory closes every overlapping block, even when the forecast is too old to use', () => {
  const sca = [{event: 'Small Craft Advisory', onset: '2026-09-29T06:00:00-07:00', ends: '2026-09-29T21:00:00-07:00'}];
  for (const ageH of [4, 40]) {
    const file = buildScores({region: REGION, intel: feed({ageH}), daily: daily(sca), grounds: GROUNDS, targets: TARGETS, dates: [DATE, NEXT], now: NOW});
    const next = file.rows.filter(r => r.date === NEXT);
    assert.ok(next.every(r => r.gate === 'advisory' && r.rank === null && r.conditions.reasons[0] === 'Small Craft Advisory'), `age ${ageH}`);
  }
  assert.ok(buildScores({region: REGION, intel: feed(), daily: daily(sca), grounds: GROUNDS, targets: TARGETS, dates: [DATE], now: NOW}).rows.every(r => r.gate === 'pass'));
});

test('a forecast past the drop age is never a best bet; model disagreement lowers conditions and evidence', () => {
  const stale = build({ageH: 40});
  assert.ok(stale.rows.every(r => r.conditions.value === null && r.conditions.evidence === 'Insufficient' && r.rank === null && r.evidence === 'Insufficient'));
  assert.deepEqual(bestBets(stale), []);
  // The second model 5 kt windier (MODEL_GAP.wind is 4): the comfort word comes from the rougher model as always, then disagreement scales it.
  const split = build({by: p => p === 'central' ? {ecmwf_wind: 11} : {}});
  const r = row(split, 'Morro Bay coast', DATE, 'morning');
  const raw = {comfortable: 1, bumpy: 0.5}[r.conditions.comfort];
  assert.deepEqual([r.conditions.value, r.conditions.evidence, r.evidence], [Math.round(raw * WEIGHTS_V1.models_disagree * 100) / 100, 'Low', 'Low']);
  assert.ok(r.conditions.reasons.includes('forecast models disagree'));
});

test('an incomplete marine alert check (one zone or both missing) is never ranked; a found advisory still closes; a complete check ranks', () => {
  const full = daily().sources, [first] = Object.keys(full);
  const scores = sources => buildScores({region: REGION, intel: feed(), daily: {sources}, grounds: GROUNDS, targets: TARGETS, dates: [DATE], now: NOW});
  // Control: the same calm forecast with every zone checked ranks every block.
  const complete = scores(full);
  assert.equal(complete.advisories_checked, true);
  assert.equal(complete.rows.filter(r => r.rank !== null).length, GROUNDS.length * BLOCKS.length);
  assert.equal(bestBets(complete).length, 3);
  for (const [name, sources] of [['both missing', {}], ['one missing', {[first]: full[first]}], ['one failed', {...full, [first]: {...full[first], status: 'error'}}]]) {
    const file = scores(sources);
    assert.equal(file.advisories_checked, false, name);
    assert.ok(file.rows.every(r => r.gate === 'unchecked' && r.rank === null && r.conditions.value === null && r.evidence === 'Insufficient'), name);
    assert.ok(file.rows.every(r => r.conditions.reasons.some(x => x.includes('the marine alert check is unavailable')) && r.conditions.reasons.some(x => /^wind /.test(x))), name);
    assert.deepEqual(bestBets(file, {n: 50}), [], name);
  }
  // An advisory in the zone that was checked closes the block even though the other zone was not checked.
  const sca = [{event: 'Small Craft Advisory', onset: '2026-09-28T06:00:00-07:00', ends: '2026-09-28T21:00:00-07:00'}];
  const partial = scores({[first]: {...full[first], data: {alerts: sca}}});
  assert.ok(partial.rows.every(r => r.gate === 'advisory' && r.rank === null && r.conditions.reasons[0] === 'Small Craft Advisory'));
});

test('a recommendation needs a current alert check: old or future-dated checks abstain like a missing one; a known advisory still closes', () => {
  const checkedAgo = (hours, alerts = []) => {
    const day = daily(alerts);
    for (const z of Object.values(day.sources)) z.checked_at = new Date(NOW - hours * 3600000).toISOString();
    return buildScores({region: REGION, intel: feed(), daily: day, grounds: GROUNDS, targets: TARGETS, dates: [DATE], now: NOW});
  };
  // Fresh controls: half an hour and just inside the limit rank every block.
  for (const h of [0.5, ALERT_CHECK_MAX_HOURS - 1]) {
    const file = checkedAgo(h);
    assert.equal(file.advisories_checked, true, `${h} h`);
    assert.equal(file.rows.filter(r => r.rank !== null).length, GROUNDS.length * BLOCKS.length, `${h} h`);
  }
  // Stale: just past the limit, a week old (the checker's probe), and a check stamped two hours in the future.
  for (const h of [ALERT_CHECK_MAX_HOURS + 1, 7 * 24, -2]) {
    const file = checkedAgo(h);
    assert.equal(file.advisories_checked, false, `${h} h`);
    assert.ok(file.rows.every(r => r.gate === 'unchecked' && r.rank === null && r.conditions.reasons.includes('the marine alert check is unavailable')), `${h} h`);
    assert.deepEqual(bestBets(file, {n: 50}), [], `${h} h`);
  }
  // One zone stale, the other fresh: every required zone must be current.
  const mixed = daily(), [first] = Object.keys(mixed.sources);
  mixed.sources[first].checked_at = new Date(NOW - 7 * 24 * 3600000).toISOString();
  assert.equal(buildScores({region: REGION, intel: feed(), daily: mixed, grounds: GROUNDS, targets: TARGETS, dates: [DATE], now: NOW}).advisories_checked, false);
  // The checker's second probe: one zone checked half an hour ago, the other stamped two hours ahead, in both orders, abstains;
  // the same file with both zones half an hour old ranks (the valid control).
  const zoneKeys = Object.keys(daily().sources);
  const stamped = (offsets, alerts = []) => {
    const day = daily(alerts);
    zoneKeys.forEach((k, i) => { day.sources[k].checked_at = new Date(NOW + offsets[i] * 3600000).toISOString(); });
    return buildScores({region: REGION, intel: feed(), daily: day, grounds: GROUNDS, targets: TARGETS, dates: [DATE], now: NOW});
  };
  assert.equal(stamped([-0.5, -0.5]).rows.filter(r => r.rank !== null).length, GROUNDS.length * BLOCKS.length, 'valid control');
  for (const offsets of [[-0.5, 2], [2, -0.5]]) {
    const file = stamped(offsets);
    assert.equal(file.advisories_checked, false, `${offsets}`);
    assert.ok(file.rows.every(r => r.gate === 'unchecked' && r.rank === null), `${offsets}`);
    assert.deepEqual(bestBets(file, {n: 50}), [], `${offsets}`);
  }
  // A week-old check that still lists an overlapping advisory closes the block (not merely unchecked).
  const sca = [{event: 'Small Craft Advisory', onset: '2026-09-28T06:00:00-07:00', ends: '2026-09-28T21:00:00-07:00'}];
  assert.ok(checkedAgo(7 * 24, sca).rows.every(r => r.gate === 'advisory' && r.rank === null && r.conditions.reasons[0] === 'Small Craft Advisory'));
  // So does a future-stamped zone next to a valid one.
  assert.ok(stamped([-0.5, 2], sca).rows.every(r => r.gate === 'advisory' && r.rank === null && r.conditions.reasons[0] === 'Small Craft Advisory'));
  const zones = zoneKeys.map(k => k.replace(/^alerts-/, ''));
  assert.equal(alertCheckCurrent(daily().sources, zones, NOW), true);
  assert.equal(alertCheckCurrent(undefined, zones, NOW), false);
  assert.equal(alertCheckCurrent(daily().sources, [], NOW), false);
  const bad = daily();
  bad.sources[zoneKeys[0]].checked_at = 'not a time';
  assert.equal(alertCheckCurrent(bad.sources, zones, NOW), false);
});

test('a block is ranked only when every one of its hours has a rated forecast (missing timestamps or missing values); Rough still closes', () => {
  /** The feed with GFS timestamps removed (set to null, as a gap in the series reads) at these local hours of DATE. */
  const without = (hours, opts = {}) => {
    const intel = feed(opts), drop = new Set(hours.map(h => at(DATE, h)));
    for (const p of intel.forecast.models.gfs_global.data) p.hourly.time = p.hourly.time.map(t => drop.has(t) ? null : t);
    return buildScores({region: REGION, intel, daily: daily(), grounds: GROUNDS, targets: TARGETS, dates: [DATE], now: NOW});
  };
  const morning = file => file.rows.filter(r => r.block === 'morning');
  // Control: the full calm morning ranks at every ground.
  assert.ok(morning(without([])).every(r => r.gate === 'pass' && r.rank !== null));
  for (const [name, hours, gap] of [['two of three missing', [7, 8], '2 of 3'], ['one missing', [6], '1 of 3']]) {
    const file = without(hours);
    assert.ok(morning(file).every(r => r.gate === 'incomplete' && r.rank === null && r.conditions.value === null && r.evidence === 'Insufficient'
      && r.conditions.reasons.includes(`${gap} hours have no forecast`)), name);
    assert.ok(file.rows.filter(r => r.block === 'midday').every(r => r.gate === 'pass' && r.rank !== null), `${name}: other blocks unaffected`);
    assert.ok(bestBets(file, {n: 50}).every(r => r.block !== 'morning'), name);
  }
  // A timestamp present with no usable values is as missing as an absent one.
  const NONE = Object.fromEntries([...Object.keys(CALM), ...Object.keys(ROUGH), 'wave_period', 'swell_wave_height', 'swell_wave_period', 'swell_wave_direction',
    'secondary_swell_wave_height', 'secondary_swell_wave_direction', 'wind_wave_period'].map(k => [k, null]));
  const blank = build({by: (_, t) => t === at(DATE, 7) ? NONE : {}});
  assert.ok(morning(blank).filter(r => r.date === DATE).every(r => r.gate === 'incomplete' && r.rank === null));
  // Rough in the hour that is there still closes the block as rough, not merely incomplete.
  const rough = without([7, 8], {by: (_, t) => t === at(DATE, 6) ? ROUGH : {}});
  assert.ok(morning(rough).every(r => r.gate === 'rough' && r.rank === null));
});

test('blocks that have already ended today are left out', () => {
  const file = build({}, {now: Date.parse('2026-09-28T19:30:00Z')});   // 12:30 local
  assert.deepEqual([...new Set(file.rows.filter(r => r.date === DATE).map(r => r.block))], ['afternoon', 'evening']);
  assert.equal(file.rows.filter(r => r.date === NEXT).length, GROUNDS.length * BLOCKS.length);
});

test('the score file names only allowlisted grounds and forecast point ids, never a coordinate', () => {
  const file = build({by: (p, t) => p === 'avila' && t === at(DATE, 13) ? ROUGH : {}});
  const text = JSON.stringify(file);
  assert.equal(COORDINATE.test(JSON.stringify(file.rows)), false);   // the header's ISO timestamps (16:05:00.000) look like decimals to it
  assert.equal(/latitude|longitude|SC26-|anchor/.test(text), false);
  assert.ok(file.rows.every(r => PUBLIC.some(g => g.name === r.area) && POINTS.includes(r.point)));
  assert.equal(/probability|percent|%|hotspot/i.test(JSON.stringify(file.rows)), false);
});

test('the offline script writes the score file and prints the top three bets', t => {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-score-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeFileSync(join(dir, 'intel.json'), JSON.stringify(feed()));
  writeFileSync(join(dir, 'daily.json'), JSON.stringify(daily()));
  const out = execFileSync(process.execPath, [new URL('../scripts/advisor/build-scores.mjs', import.meta.url).pathname, '--intel', join(dir, 'intel.json'),
    '--daily', join(dir, 'daily.json'), '--now', new Date(NOW).toISOString(), '--days', '2', '--out', join(dir, 'scores.json')], {encoding: 'utf8'});
  const file = JSON.parse(readFileSync(join(dir, 'scores.json')));
  assert.deepEqual(file.rows.length, GROUNDS.length * BLOCKS.length * 2);
  assert.match(out, /^morro-bay v1: 16 rows \(16 open\)/);
  assert.equal(out.trim().split('\n').length, 4);
});

// ---- slice 1b: the reply-path catalog, the ADVISOR_BEST_BETS switch, the prompt rule and get_best_bets ----

globalThis.DEPLOYMENT = read('../deployments/production.json');
const {groundCatalog, scoresFromCatalog} = await import('../server/advisor/score/best-bets.ts');
const {TOOL_BY_NAME, toolsForRole} = await import('../server/advisor/tools/index.ts');
const {SURE_WORDS} = await import('../server/advisor/tools/get_best_bets.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');
const {systemPrompt, BEST_BETS_RULE} = await import('../server/advisor/prompts/system.ts');
const CATALOG = read('../catalog/advisor/best-bet-grounds.json');
const ON = advisorSettings({ADVISOR_BEST_BETS: 'true'});
// The whole tool result must reach the model complete: engine.ts cuts every tool result at TOOL_RESULT_MAX characters, and a cut
// JSON no longer parses and loses the note (checker RETURN at 74c2ea05: the calm Morro Bay result was 5,098 characters). fitBets
// keeps it inside the limit by cutting only best bets, so the budget is the engine's own limit, not a number of this file.
const {TOOL_RESULT_MAX} = await import('../server/advisor/tools/tool.ts');
const {fitBets} = await import('../server/advisor/tools/get_best_bets.ts');
const RESULT_BUDGET = TOOL_RESULT_MAX;
/** What the reply engine sends the model for a tool result (engine.ts: JSON.stringify(result).slice(0, TOOL_RESULT_MAX)). */
const sent = r => JSON.stringify(r ?? null).slice(0, TOOL_RESULT_MAX);
const person = (over = {}) => ({id: 'c1', phone_hash: 'h', phone_enc: 'ENC', web_session: null, channel: 'imessage', role: 'angler', language: 'en', status: 'active', home_port: null, ...over});
const valid = d => ({schema_version: 1, region_id: 'morro-bay', generated_at: new Date(NOW - 1800000).toISOString(), reports: [], health: {}, catch_probability: null, bite_score: null, ...d});
const feeds = ({intel = feed(), day = daily()} = {}) => async url => /intelligence\.json$/.test(url) ? intel : /latest\.json$/.test(url) ? valid(day) : Promise.reject(Error('no feed'));
// Slice 5 re-scope (#3874 RETURN 3): get_best_bets answers only for one exact harbor, so the shared helper names Morro Bay
// unless a test passes its own port.
const bets = (input = {}, {language = 'en', ...f} = {}) => TOOL_BY_NAME.get('get_best_bets').run({port: 'morro-bay', ...input}, {env: {}, contact: person(), message: {id: 'in1'}, db: null,
  deps: {feeds: feeds(f)}, language, settings: ON, now: NOW}).then(o => o.result);

test('the reply-path ground catalog is the builder\'s output for the reviewed files (drift fails), with no coordinate or target id', () => {
  assert.deepEqual(CATALOG.regions['morro-bay'], groundCatalog(GROUNDS, TARGETS), 'rerun: node scripts/advisor/build-scores.mjs --grounds-out catalog/advisor/best-bet-grounds.json');
  assert.equal(/latitude|longitude|SC26-|target_ids/.test(JSON.stringify(CATALOG)), false);
  assert.equal(COORDINATE.test(JSON.stringify(CATALOG.regions)), false);
  // The catalog path scores exactly as the raw builder does.
  const opts = {region: REGION, intel: feed(), daily: daily(), dates: [DATE, NEXT], now: NOW};
  assert.deepEqual(scoresFromCatalog({...opts, grounds: CATALOG.regions['morro-bay']}), buildScores({...opts, grounds: GROUNDS, targets: TARGETS}));
});

test('get_best_bets and its prompt rule are offered only with ADVISOR_BEST_BETS on; off, the cached prompt is unchanged', () => {
  const names = (c, s) => toolsForRole(person(c), s).map(t => t.name);
  for (const s of [undefined, advisorSettings(), advisorSettings({ADVISOR_BEST_BETS: 'yes'})]) assert.ok(!names({}, s).includes('get_best_bets'));
  for (const role of ['angler', 'skipper', 'crew']) assert.ok(names({role}, ON).includes('get_best_bets'), role);
  assert.deepEqual(names({}, ON).filter(n => n !== 'get_best_bets'), names({}, advisorSettings()), 'the switch adds one tool and removes none');
  for (const lang of ['en', 'es']) {
    assert.equal(systemPrompt(lang, {}), systemPrompt(lang));
    assert.ok(!systemPrompt(lang).includes('get_best_bets') && systemPrompt(lang, {bestBets: true}).includes(BEST_BETS_RULE));
    assert.ok(systemPrompt(lang, {bestBets: true}).includes('Never state odds, chances, percentages or a bite score'), 'the no-odds rule stays');
  }
  assert.match(BEST_BETS_RULE, /never a percentage, odds, a score number/);
});

test('get_best_bets: one clear call per open block, reasons and confidence in words, never a percentage or a coordinate', async () => {
  const r = await bets();
  assert.equal(r.dates.length, 7);
  assert.equal(r.best_bets.length, 3);
  const top = Object.entries(H).sort((a, b) => b[1] - a[1])[0][0];
  assert.deepEqual(r.best_bets.map(b => [b.area, b.date, b.hours]), [[top, DATE, '06:00-09:00'], [top, DATE, '09:00-12:00'], [top, DATE, '12:00-15:00']]);
  assert.ok(r.best_bets.every(b => b.day === 'today' && b.comfort === 'comfortable' && b.confidence_words === SURE_WORDS.en.Moderate && !('reasons' in b)));
  const [first] = r.best_bets;
  assert.ok(first.factors.find(f => f.factor === 'sea comfort').reading.includes('wind ')
    && first.factors.find(f => f.factor === 'reef structure').reading.includes('terrain grade measures structure, not fish'));
  assert.deepEqual([r.angler, r.go_no_go[0], r.advisories_checked], ['small_boat', {date: DATE, call: 'go', day: 'today',
    why: ['Diablo coast, Morro Bay coast: comfortable 06:00-18:00']}, true]);
  const text = JSON.stringify(r), data = JSON.stringify({...r, note: undefined});   // the note itself says "Never a percentage"
  assert.equal(/\d\s*%/.test(text), false, text);
  assert.equal(/percent|probability|hotspot|rank|latitude|longitude|SC26-/i.test(data), false, data);
  assert.equal(COORDINATE.test(JSON.stringify(r.best_bets)), false);
  assert.ok(text.length < RESULT_BUDGET, `${text.length} chars`);
  // A date word narrows the call; Spanish gets Spanish confidence words.
  assert.ok((await bets({date: 'tomorrow'})).best_bets.every(b => b.date === NEXT));
  assert.equal((await bets({}, {language: 'es'})).best_bets[0].confidence_words, SURE_WORDS.es.Moderate);
});

test('get_best_bets (slice 8): with ADVISOR_HOWD_IT_GO a call for one named day records that trip; off, a week or a weekend, nothing', async () => {
  const run = (input, settings = advisorSettings({ADVISOR_BEST_BETS: 'true', ADVISOR_HOWD_IT_GO: 'true'}), f = {}) => TOOL_BY_NAME.get('get_best_bets')
    .run({port: 'morro-bay', ...input}, {env: {}, contact: person(), message: {id: 'in1'}, db: null, deps: {feeds: feeds(f)}, language: 'en', settings, now: NOW});
  assert.deepEqual((await run({date: 'tomorrow', angler: 'kayak'})).actions, [{type: 'trip_record', port: 'morro-bay', tripDate: NEXT, angler: 'kayak'}]);
  assert.deepEqual((await run({date: NEXT})).actions, [{type: 'trip_record', port: 'morro-bay', tripDate: NEXT, angler: 'small_boat'}]);
  for (const [name, out] of [['off', await run({date: 'tomorrow'}, ON)], ['no day', await run({})], ['not a day', await run({date: 'soon'})],
    ['weekend', await run({date: 'this weekend'})], ['stale forecast', await run({date: 'tomorrow'}, undefined, {intel: feed({ageH: 40})})],
    ['unknown harbor', await run({port: 'Morro Bay or Avila', date: 'tomorrow'})]])
    assert.equal(out.actions, undefined, name);
  // Checker RETURN at ab3775b2: a comparison parses to one date (the first day matched) but is not one trip; a named day still is.
  for (const date of ['Monday or Tuesday', 'today or tomorrow', 'tomorrow or Wednesday', `${NEXT} or ${DATE}`, '¿el lunes o el martes?'])
    assert.equal((await run({date})).actions, undefined, date);
  // Checker RETURN at 6a3b754d: only a whole-text one-day shape records; an open-ended or extra phrase fails closed.
  for (const date of ['tomorrow or the following day', 'tomorrow or 12/01', 'tomorrow through next week', 'maybe tomorrow', 'tomorrow or so'])
    assert.equal((await run({date})).actions, undefined, date);
  for (const date of ['Tuesday', 'mañana por la mañana', 'tomorrow morning', NEXT, `Tuesday (${NEXT})`])
    assert.deepEqual((await run({date})).actions?.[0]?.tripDate, NEXT, date);
  assert.deepEqual((await run({date: 'tomorrow through next week'})).result, (await run({date: 'tomorrow through next week'}, ON)).result,
    'failing closed leaves the result alone');
  assert.deepEqual((await run({date: 'Monday or Tuesday'})).result, (await run({date: 'Monday or Tuesday'}, ON)).result, 'gating the record leaves the result alone');
  assert.deepEqual((await run({date: 'tomorrow'})).result, (await run({date: 'tomorrow'}, ON)).result, 'the model sees the same result either way');
});

test('get_best_bets: an advisory day is listed closed; a stale forecast or an incomplete alert check makes no call; other regions are not covered', async () => {
  const sca = [{event: 'Small Craft Advisory', onset: '2026-09-29T00:00:00-07:00', ends: '2026-09-29T23:00:00-07:00'}];
  const shut = await bets({}, {day: daily(sca)});
  assert.deepEqual(shut.go_no_go[1], {date: NEXT, call: 'no-go', why: ['Small Craft Advisory'], day: 'tomorrow'});
  assert.ok(shut.best_bets.every(b => b.date !== NEXT) && /no-go says why/.test(shut.note));
  const stale = await bets({}, {intel: feed({ageH: 40})});
  assert.equal(stale.error, 'forecast not usable');
  assert.equal('best_bets' in stale, false);
  const unchecked = await bets({}, {day: {sources: {}}});
  assert.deepEqual([unchecked.best_bets, unchecked.advisories_checked], [[], false]);
  assert.match(unchecked.note, /could not be checked or the check is old: make no call/);
  // The checker's probe: a fresh forecast with a week-old alert check makes no call.
  const weekOld = daily();
  for (const z of Object.values(weekOld.sources)) z.checked_at = '2026-09-21T12:00:00Z';
  const old = await bets({date: DATE}, {day: {...weekOld, generated_at: '2026-09-21T12:00:00Z'}});
  assert.deepEqual([old.best_bets, old.advisories_checked], [[], false]);
  // The checker's second probe: one zone checked half an hour ago, the other two hours ahead, makes no call.
  const ahead = daily(), [z0, z1] = Object.values(ahead.sources);
  z0.checked_at = new Date(NOW - 1_800_000).toISOString();
  z1.checked_at = new Date(NOW + 2 * 3_600_000).toISOString();
  const future = await bets({date: DATE}, {day: ahead});
  assert.deepEqual([future.best_bets, future.advisories_checked], [[], false]);
  // The checker's probe: 07:00 and 08:00 missing from GFS, so 06:00-09:00 is never a call; the rest of the day still is.
  const thin = feed();
  for (const p of thin.forecast.models.gfs_global.data) p.hourly.time = HOURS.map(t => [at(DATE, 7), at(DATE, 8)].includes(t) ? null : t);
  const gappy = await bets({date: DATE}, {intel: thin});
  assert.ok(gappy.best_bets.length && gappy.best_bets.every(b => b.hours !== '06:00-09:00'));
  assert.equal((await bets({port: 'monterey'})).unavailable, true);
  assert.equal((await bets({date: '2026-09-01'})).error, 'that date has passed');
  assert.equal((await bets({date: '2026-10-20'})).beyond_horizon, true);
});

// ---- slice 5: "can I go?" per angler type (G 2026-11-28 ~13:4x: safety go/no-go is core) ----

const {safetyCalls, boatCall, hoursOf, ANGLER_TYPES, NO_THRESHOLDS, CAPTAIN_DECIDES, SHORE_NOT_BOAT, UNRATED, NO_DEPARTURE, ROUGH_DEPARTURE} = await import('../server/advisor/score/safety.ts');
const {ALERT_CHECK_UNAVAILABLE} = await import('../server/advisor/answers/conditions.ts');
const {BAR_CHECK} = await import('../packages/coast/src/bar-conditions.ts');
const roughNext = {by: (p, t) => t >= at(NEXT, 0) ? ROUGH : {}};
// Morro Bay boats leave across the 'central' point (catalog/home-ports.json forecast_point); Port San Luis across 'avila'.
const callsFor = (file, angler, departure = 'central') => Object.fromEntries(safetyCalls(file, [DATE, NEXT], angler, departure).map(d => [d.date, d]));

test('can I go: a small boat goes when some block is open, is a no-go only when every block is closed, and makes no call on thin evidence', () => {
  const calm = callsFor(build(), 'small_boat');
  assert.deepEqual([calm[DATE].call, calm[NEXT].call], ['go', 'go']);
  // A Rough afternoon at one point leaves other blocks and grounds open: still a go, never a no-go.
  const partRough = build({by: (p, t) => p === 'avila' && [12, 13, 14].some(h => at(DATE, h) === t) ? ROUGH : {}});
  assert.equal(callsFor(partRough, 'small_boat')[DATE].call, 'go');
  // Rough everywhere all day: no-go, rough seas. A small craft advisory: no-go, named.
  assert.deepEqual(callsFor(build(roughNext), 'small_boat')[NEXT], {date: NEXT, call: 'no-go', why: ['rough seas']});
  const sca = [{event: 'Small Craft Advisory', onset: '2026-09-29T00:00:00-07:00', ends: '2026-09-29T23:00:00-07:00'}];
  assert.deepEqual(callsFor(build({}, {daily: daily(sca)}), 'small_boat')[NEXT], {date: NEXT, call: 'no-go', why: ['Small Craft Advisory']});
  // An incomplete alert check, or no forecast for the day, is no call (never a go and never a no-go).
  const unchecked = callsFor(build({}, {daily: {sources: {}}}), 'small_boat');
  assert.deepEqual(unchecked[DATE], {date: DATE, call: 'no-call', why: [ALERT_CHECK_UNAVAILABLE]});
  const far = buildScores({region: REGION, intel: feed(), daily: daily(), grounds: GROUNDS, targets: TARGETS, dates: ['2026-10-03'], now: NOW});
  assert.deepEqual(safetyCalls(far, ['2026-10-03'], 'small_boat', 'central'), [{date: '2026-10-03', call: 'no-call', why: [UNRATED]}]);
  // Habitat never decides safety: the same seas give the same call with or without mapped reef.
  const bare = build();
  for (const r of bare.rows) { r.habitat = {value: null, evidence: 'Insufficient', reasons: []}; r.rank = null; }
  assert.equal(boatCall(bare.rows.filter(r => r.date === DATE), 'central').call, 'go');
  assert.equal(boatCall([], 'central'), null, 'a day with no block left gets no call');
  // A port whose coast has no forecast row clears nothing, however calm the grounds are.
  assert.deepEqual(boatCall(bare.rows.filter(r => r.date === DATE), 'nowhere'), {call: 'no-call', why: [NO_DEPARTURE]});
  assert.equal(hoursOf(['evening', 'morning', 'midday']), '06:00-12:00, 15:00-18:00');
});

test('can I go (advisor eval F1): an old ECMWF run never holds a current GFS forecast; a held forecast says its age, not UNRATED', () => {
  const aged = ages => { const f = feed(); for (const [id, h] of Object.entries(ages)) f.forecast.models[id].meta.last_run_initialisation_time = NOW / 1000 - h * 3600; return f; };
  const scores = intel => buildScores({region: REGION, intel, daily: daily(), grounds: GROUNDS, targets: TARGETS, dates: [DATE, NEXT], now: NOW});
  // ECMWF IFS/WAM are 8-20 h old twice a day by cadence while GFS is current: rated from GFS, with no model comparison claimed.
  const cadence = scores(aged({gfs_global: 11, ncep_gfswave016: 11, ecmwf_ifs025: 19, ecmwf_wam: 19}));
  assert.deepEqual([callsFor(cadence, 'small_boat')[DATE].call, callsFor(cadence, 'small_boat')[NEXT].call], ['go', 'go']);
  assert.equal(cadence.forecast_age_hours, 11);
  assert.ok(cadence.rows.every(r => r.conditions.models_compared?.paired === 0 && r.conditions.models_agree === null && r.conditions.comfort !== 'comfortable'),
    'without a current second opinion nothing reads Comfortable or claims agreement');
  // The old second opinion still closes a block: ECMWF/WAM Rough at 19 h with GFS calm is a no-go, never a go.
  const ecmwfRough = aged({gfs_global: 11, ncep_gfswave016: 11, ecmwf_ifs025: 19, ecmwf_wam: 19});
  for (const id of ['ecmwf_ifs025', 'ecmwf_wam']) for (const p of ecmwfRough.forecast.models[id].data)
    for (const k of Object.keys(p.hourly)) if (k !== 'time') p.hourly[k] = p.hourly[k].map(() => k.startsWith('wave') ? 12 : k.startsWith('wind_speed') ? 30 : 38);
  assert.deepEqual(callsFor(scores(ecmwfRough), 'small_boat')[DATE], {date: DATE, call: 'no-go', why: ['rough seas']});
  // A GFS run past the hold holds the calm words: no call, and the reason is the run's age.
  const held = scores(aged({gfs_global: 19, ncep_gfswave016: 19}));
  assert.deepEqual(callsFor(held, 'small_boat')[DATE], {date: DATE, call: 'no-call', why: ['forecast run is 19 h old']});
  assert.ok(!callsFor(held, 'small_boat')[DATE].why.includes(UNRATED));
  // Rough stays rough at that age: a no-go, never a no-call.
  assert.deepEqual(callsFor(scores(feed({by: () => ROUGH, ageH: 19})), 'small_boat')[DATE], {date: DATE, call: 'no-go', why: ['rough seas']});
});

test('can I go (checker RETURN 1 at 2bcc5f12): a calm stale second opinion never stands in for a missing current reading', () => {
  const scores = intel => buildScores({region: REGION, intel, daily: daily(), grounds: GROUNDS, targets: TARGETS, dates: [DATE, NEXT], now: NOW});
  /** 11 h GFS wind, a calm WAM run 19 h old, and GFS-Wave changed by `wave` (no model, an errored model, or empty samples); `wam` false drops WAM too. */
  const probe = ({wave, wam = true, ecmwf = 11, over = {}}) => {
    const f = feed({by: () => over});
    for (const [id, h] of Object.entries({gfs_global: 11, ncep_gfswave016: 11, ecmwf_ifs025: ecmwf, ecmwf_wam: 19})) f.forecast.models[id].meta.last_run_initialisation_time = NOW / 1000 - h * 3600;
    wave(f.forecast.models);
    if (!wam) delete f.forecast.models.ecmwf_wam;
    return scores(f);
  };
  const cases = {
    'no GFS-Wave model': m => { delete m.ncep_gfswave016; },
    'GFS-Wave errored': m => { m.ncep_gfswave016.error = 'timeout'; },
    'GFS-Wave samples missing': m => { for (const p of m.ncep_gfswave016.data) p.hourly.wave_height = p.hourly.wave_height.map(() => null); },
  };
  for (const [name, wave] of Object.entries(cases)) {
    const file = probe({wave});
    const call = callsFor(file, 'small_boat')[DATE].call;
    assert.notEqual(call, 'go', `${name}: a calm 19 h WAM is not the only sea reading behind a go`);
    assert.equal(call, callsFor(probe({wave, wam: false}), 'small_boat')[DATE].call, `${name}: same call as with the stale WAM removed`);
    assert.ok(file.rows.every(r => r.rank === null), `${name}: nothing is ranked on a stale-only sea`);
    assert.ok(file.rows.every(r => r.conditions.comfort !== 'comfortable'), name);
    // The stale run still warns: a Rough 19 h WAM with no current sea is a no-go, never a no-call.
    assert.deepEqual(callsFor(probe({wave, over: {wam: 12}}), 'small_boat')[DATE], {date: DATE, call: 'no-go', why: ['rough seas']}, `${name}: rough stale WAM`);
  }
  // Wind too: GFS wind missing with a calm 19 h ECMWF run is never a go.
  const noWind = probe({wave: m => { for (const p of m.gfs_global.data) p.hourly.wind_speed_10m = p.hourly.wind_speed_10m.map(() => null); }, ecmwf: 19});
  assert.notEqual(callsFor(noWind, 'small_boat')[DATE].call, 'go');
  assert.ok(noWind.rows.every(r => r.rank === null));
  // Control: with current GFS-Wave the same stale WAM is only a rougher check, so the day is still a go.
  assert.equal(callsFor(probe({wave: () => {}}), 'small_boat')[DATE].call, 'go');
});

test('can I go: a go is tied to its area and hours and to the departure coast, both ways (checker RETURN 1 at cae5f788)', () => {
  const roughAt = point => build({by: p => p === point ? ROUGH : {}});
  // Morro Bay coast Rough, Avila calm: leaving Morro Bay is a no-go (its own coast is Rough); leaving Port San Luis is a go
  // that names only the Avila-side grounds.
  assert.deepEqual(callsFor(roughAt('central'), 'small_boat')[DATE], {date: DATE, call: 'no-go', why: [ROUGH_DEPARTURE]});
  assert.deepEqual(callsFor(roughAt('central'), 'small_boat', 'avila')[DATE].why,
    ['Diablo coast: comfortable 06:00-18:00']);
  // The reverse: Avila Rough, Morro Bay coast calm.
  assert.deepEqual(callsFor(roughAt('avila'), 'small_boat')[DATE], {date: DATE, call: 'go', why: ['Morro Bay coast: comfortable 06:00-18:00']});
  assert.deepEqual(callsFor(roughAt('avila'), 'small_boat', 'avila')[DATE], {date: DATE, call: 'no-go', why: [ROUGH_DEPARTURE]});
  // Only the hours both coasts are open: Morro Bay Rough in the morning, Avila Rough in the afternoon.
  const split = build({by: (p, t) => (p === 'central' && [6, 7, 8].some(h => at(DATE, h) === t)) || (p === 'avila' && [12, 13, 14].some(h => at(DATE, h) === t)) ? ROUGH : {}});
  assert.deepEqual(callsFor(split, 'small_boat')[DATE].why, ['Diablo coast: comfortable 09:00-12:00, 15:00-18:00',
    'Morro Bay coast: comfortable 09:00-18:00']);
  // A kayak leaving a Rough coast is a no-go; a charter's sea reading is its port's.
  assert.equal(callsFor(roughAt('central'), 'kayak')[DATE].call, 'no-go');
  assert.equal(callsFor(roughAt('central'), 'charter')[DATE].sea, 'no-go');
  assert.equal(callsFor(roughAt('central'), 'charter', 'avila')[DATE].sea, 'go');
});

test('can I go: charter defers to the captain; kayak and shore are never cleared, and only get stricter than a boat', () => {
  for (const [file, sea] of [[build(), 'go'], [build(roughNext), 'no-go']]) {
    const day = callsFor(file, 'charter')[NEXT];
    assert.deepEqual([day.call, day.why[0], day.sea], ['captain-decides', CAPTAIN_DECIDES, sea]);
    const kayak = callsFor(file, 'kayak')[NEXT], shore = callsFor(file, 'shore')[NEXT];
    assert.deepEqual([kayak.call, kayak.sea], [sea === 'no-go' ? 'no-go' : 'cannot-clear', sea]);
    if (sea === 'go') assert.deepEqual(kayak.why, [NO_THRESHOLDS]);
    assert.deepEqual([shore.call, shore.why], ['cannot-clear', [NO_THRESHOLDS, SHORE_NOT_BOAT]], 'boat seas never clear or close a shore trip');
  }
  for (const angler of ANGLER_TYPES) for (const d of safetyCalls(build(), [DATE, NEXT], angler, 'central')) {
    if (angler !== 'small_boat') assert.notEqual(d.call, 'go', `${angler} is never a go`);
  }
});

test('get_best_bets: "can I go?" for the angler type; kayak and shore get no boat ground; the rule never turns no-call into a go', async () => {
  const kayak = await bets({angler: 'kayak'});
  assert.deepEqual([kayak.angler, kayak.best_bets], ['kayak', []]);
  assert.ok(kayak.go_no_go.length === 7 && kayak.go_no_go.every(d => ['cannot-clear', 'no-go'].includes(d.call)));
  assert.match(kayak.note, /No ground call for kayak or shore/);
  assert.deepEqual((await bets({angler: 'shore'})).best_bets, []);
  const charter = await bets({angler: 'charter'});
  // A charter week of captain-decides lines leaves room for the one call to book, with its reasons (fitBets keeps the result whole).
  assert.ok(charter.best_bets.length >= 1 && charter.best_bets[0].factors.length > 0);
  assert.ok(charter.go_no_go.every(d => d.call === 'captain-decides'));
  assert.match(charter.note, /the captain picks the spot/);
  // Unknown or missing angler type: the reference small boat (the tool's behaviour before slice 5).
  assert.equal((await bets({angler: 'jetski'})).angler, 'small_boat');
  // The fixture forecast covers four days: days 5-7 of the week are no call, not a go.
  assert.deepEqual((await bets()).go_no_go.slice(4).map(d => d.call), ['no-call', 'no-call', 'no-call']);
  assert.match(BEST_BETS_RULE, /answer "can I go\?" first from get_best_bets' go_no_go/);
  assert.match(BEST_BETS_RULE, /never turn a no-call or cannot-clear into a go/);
  const size = JSON.stringify(await bets()).length;
  assert.ok(size < RESULT_BUDGET, `${size} chars`);
});

test('get_best_bets: with an explicit port, the model gets only that port\'s go, grounds and hours, both ways (checker RETURN 1 at cae5f788)', async () => {
  const roughAt = point => feed({by: p => p === point ? ROUGH : {}});
  // Morro Bay Rough, Avila calm. From Morro Bay: no-go on every forecast day and no best bet, though Avila-side grounds are open.
  const fromMorro = await bets({port: 'morro-bay', date: DATE}, {intel: roughAt('central')});
  assert.deepEqual(fromMorro.go_no_go, [{date: DATE, call: 'no-go', why: [ROUGH_DEPARTURE], day: 'today'}]);
  assert.deepEqual(fromMorro.best_bets, []);
  assert.match(fromMorro.note, /No open block on these days/);
  assert.equal(fromMorro.bar_check, BAR_CHECK, 'Morro Bay has a regulated bar: the bar line rides along');
  // The same forecast from Port San Luis: a go naming only the Avila-side grounds, best bets there only, no bar line.
  const fromAvila = await bets({port: 'port-san-luis', date: DATE}, {intel: roughAt('central')});
  assert.deepEqual(fromAvila.go_no_go[0].why, ['Diablo coast: comfortable 06:00-18:00']);
  assert.ok(fromAvila.best_bets.length === 3 && fromAvila.best_bets.every(b => b.area === 'Diablo coast'));
  assert.equal('bar_check' in fromAvila, false);
  // The reverse: Avila Rough, Morro Bay calm.
  const reverse = await bets({port: 'morro-bay', date: DATE}, {intel: roughAt('avila')});
  assert.deepEqual(reverse.go_no_go[0], {date: DATE, call: 'go', why: ['Morro Bay coast: comfortable 06:00-18:00'], day: 'today'});
  assert.ok(reverse.best_bets.length === 3 && reverse.best_bets.every(b => b.area === 'Morro Bay coast'));
  assert.doesNotMatch(JSON.stringify(reverse.go_no_go), /Pecho|Diablo/);
  assert.doesNotMatch(JSON.stringify([fromMorro, fromAvila, reverse]), /Pecho Rock/);
  assert.deepEqual((await bets({port: 'port-san-luis', date: DATE}, {intel: roughAt('avila')})).go_no_go[0].call, 'no-go');
  // The two directions are different answers (the checker's probe: before the fix they were the same go).
  assert.notDeepEqual(fromMorro.go_no_go, reverse.go_no_go);
  assert.match(reverse.note, /for this port only: go names the open areas and their hours/);
  assert.match(reverse.note, /not the bar: give bar_check word for word/);
  assert.match(BEST_BETS_RULE, /never another area's go, and never the harbor bar/);
});

test('get_best_bets: a go only for one exact known harbor; unknown, ambiguous, negated or missing makes no call and asks (checker RETURNs 2 + 3 on #3874)', async () => {
  const run = (input, contact) => TOOL_BY_NAME.get('get_best_bets').run(input, {env: {}, contact, message: {id: 'in1'}, db: null,
    deps: {feeds: feeds()}, language: 'en', settings: ON, now: NOW}).then(o => o.result);
  const ASK = /make no call and no best bet, and do not use another port's\. Ask which harbor they leave from \(Morro Bay or Port San Luis · Avila Beach\)\.$/;
  // Calm everywhere, so any borrowed port would answer go with three best bets (the checker's probes saw exactly that).
  for (const [said, contact] of [['Unlisted Marina', person()], ['  Unlisted Marina ', person()], ['Moss Landing harbor', person({home_port: 'port-san-luis'})],
    ['Moss Landing (not Morro Bay)', person()], ['Morro Bay or Port San Luis', person()], ['not Avila', person({home_port: 'morro-bay'})], ['Morro Bay, then Avila', person()]]) {
    const r = await run({port: said, date: DATE}, contact);
    assert.deepEqual({port: r.port, go_no_go: r.go_no_go, best_bets: r.best_bets, bar: 'bar_check' in r}, {port: null, go_no_go: [], best_bets: [], bar: false}, said);
    assert.equal(r.port_asked, said.trim());
    assert.match(r.note, /^That is not one harbor you know \(port_asked\)/);
    assert.match(r.note, ASK);
    assert.equal(/morro-bay|port-san-luis|comfortable/.test(JSON.stringify({...r, note: ''})), false, said);
  }
  // No port at all, or a blank one, makes no call either, even with a saved home port (that fallback is its own later slice).
  for (const [input, contact] of [[{}, person()], [{port: '  '}, person()], [{}, person({home_port: 'port-san-luis'})], [{port: 7}, person()]]) {
    const r = await run({...input, date: DATE}, contact);
    assert.deepEqual({port: r.port, asked: r.port_asked, go_no_go: r.go_no_go, best_bets: r.best_bets}, {port: null, asked: null, go_no_go: [], best_bets: []}, JSON.stringify(input));
    assert.match(r.note, /^They have not said which harbor/);
    assert.match(r.note, ASK);
  }
  // Controls: each supported port by id, by its name, by a whole-value alias, any case or padding, still answers for that port only.
  for (const [said, port] of [['morro-bay', 'morro-bay'], ['Morro Bay', 'morro-bay'], ['  MORRO BAY ', 'morro-bay'], ['port-san-luis', 'port-san-luis'],
    ['Port San Luis', 'port-san-luis'], ['Avila Beach', 'port-san-luis'], ['Port San Luis · Avila Beach', 'port-san-luis']]) {
    const r = await run({port: said, date: DATE}, person());
    assert.equal(r.port, port, said);
    assert.equal(r.go_no_go[0].call, 'go', said);
    assert.equal(r.best_bets.length, 3, said);
  }
  // The schema tells the model the harbor is required, and the rule tells it to ask first.
  assert.deepEqual(TOOL_BY_NAME.get('get_best_bets').input_schema.required, ['port']);
  assert.match(BEST_BETS_RULE, /with the one harbor they leave from \(their saved home port counts; if you don't know it, or they name more than one, ask which first\)/);
});

// ---- slice 3: the per-factor explainer (helps / neutral / hurts) behind every call ----

const {factorsFor, GRADE_A, GRADE_B, UNTESTED, NOT_COMPARED, ALERTS_AT_LAST_CHECK} = await import('../server/advisor/score/explain.ts');
const NAMES = ['sea comfort', 'forecast agreement', 'marine alerts', 'reef structure', 'moon and pressure'];
const effects = fs => Object.fromEntries(fs.map(f => [f.factor, f.effect]));

test('explainer: a calm, agreed, checked block on grade A reef shows every input helping, and moon/pressure as untested', () => {
  const r = row(build(), 'Diablo coast', DATE, 'morning');
  const fs = factorsFor(r);
  assert.deepEqual(fs.map(f => f.factor), NAMES);
  assert.ok(H['Diablo coast'] >= GRADE_A, 'the fixture ground is grade A on the atlas cut-offs');
  assert.deepEqual(effects(fs), {'sea comfort': 'helps', 'forecast agreement': 'helps', 'marine alerts': 'helps', 'reef structure': 'helps', 'moon and pressure': 'neutral'});
  assert.match(fs[0].reading, /^comfortable, wind 6 kt NW, seas /);
  assert.match(fs[3].reading, /^best reef marks average grade A, 8 mapped reef search targets/);
  assert.deepEqual(fs[4], UNTESTED);
  assert.ok(fs.every(f => typeof f.source === 'string' && f.source.length && ['helps', 'neutral', 'hurts'].includes(f.effect)));
  assert.equal(/\d\s*%|0\.\d|rank|latitude|longitude/i.test(JSON.stringify(fs)), false, JSON.stringify(fs));
});

test('explainer: a bumpy block is neutral, disagreeing models hurt, and the reef grade follows the atlas cut-offs', () => {
  const bumpy = build({by: (p, t) => p === 'central' && [6, 7, 8].some(h => at(DATE, h) === t) ? {wind_speed_10m: 16, ecmwf_wind: 16, wind_gusts_10m: 20, ecmwf_gust: 20} : {}});
  assert.equal(effects(factorsFor(row(bumpy, 'Morro Bay coast', DATE, 'morning')))['sea comfort'], 'neutral');
  const split = row(build({by: p => p === 'central' ? {ecmwf_wind: 11} : {}}), 'Morro Bay coast', DATE, 'morning');
  const fs = factorsFor(split);
  assert.deepEqual([fs[1].effect, fs[1].reading], ['hurts', 'forecast models disagree']);
  assert.equal(fs[0].reading.includes('disagree'), false, 'disagreement is its own factor, not a sea reading');
  const graded = v => factorsFor({...split, habitat: {...split.habitat, value: v}})[3];
  assert.deepEqual([GRADE_A, GRADE_B].map(graded).map(f => f.effect), ['helps', 'neutral']);
  assert.deepEqual([graded(0.6).reading.split(',')[0], graded(0.6).effect], ['best reef marks average grade B', 'neutral']);
  assert.deepEqual([graded(0.54).reading.split(',')[0], graded(0.54).effect], ['best reef marks average grade C', 'hurts']);
});

test('explainer: forecast agreement is worded for the hours both models could be compared (real partial feeds)', () => {
  const morning = by => row(build({by}), 'Morro Bay coast', DATE, 'morning');
  const agreement = by => { const r = morning(by); assert.notEqual(r.rank, null, 'the block is still ranked'); return [factorsFor(r)[1], r.conditions.models_compared]; };
  const six = t => t === at(DATE, 6);
  // Control: all three hours have both models' wind and seas, and they agree.
  assert.deepEqual(agreement(() => ({})), [{factor: 'forecast agreement', reading: 'forecast models agree', effect: 'helps', source: 'marine forecast'}, {paired: 3, second: 3, hours: 3}]);
  // ECMWF wind present (and used) but no WAM seas in any hour: nothing could be compared; it is not "one model".
  const [noWam, nWam] = agreement(() => ({wam: null, ecmwf_wind: 16, ecmwf_gust: 20}));
  assert.deepEqual([noWam.reading, noWam.effect, nWam], [NOT_COMPARED, 'neutral', {paired: 0, second: 3, hours: 3}]);
  // WAM seas only at 06:00: agreement in one comparable hour of three is reported as such and does not count as help.
  const [oneHour, nOne] = agreement((_, t) => ({wam: six(t) ? 2 : null}));
  assert.deepEqual([oneHour.reading, oneHour.effect, nOne], ['forecast models agree in the 1 of 3 hours both could be compared', 'neutral', {paired: 1, second: 3, hours: 3}]);
  // The one comparable hour disagrees: it hurts, with the same scope.
  const [split] = agreement((_, t) => ({wam: six(t) ? 2 : null, ecmwf_wind: six(t) ? 11 : 6}));
  assert.deepEqual([split.reading, split.effect], ['forecast models disagree in the 1 of 3 hours both could be compared', 'hurts']);
  // No second-model reading at all: only then "one forecast model only".
  const [solo, nSolo] = agreement(() => ({wam: null, ecmwf_wind: null, ecmwf_gust: null}));
  assert.deepEqual([solo.reading, solo.effect, nSolo], ['one forecast model only', 'neutral', {paired: 0, second: 0, hours: 3}]);
});

test('explainer: marine alerts describe the last NWS check, not a live all-clear for a later trip', async () => {
  // An admissible older check (20 h, inside ALERT_CHECK_MAX_HOURS) and a ranked block on the next day.
  const old = {sources: Object.fromEntries(Object.values(REGION.marine_zones).map(z =>
    [`alerts-${z}`, {status: 'ok', checked_at: new Date(NOW - 20 * 3600000).toISOString(), data: {alerts: []}}]))};
  const file = build({}, {daily: old});
  assert.equal(file.advisories_checked, true);
  const later = row(file, 'Diablo coast', NEXT, 'afternoon');
  assert.notEqual(later.rank, null);
  const alerts = factorsFor(later)[2];
  assert.deepEqual([alerts.factor, alerts.reading, alerts.effect], ['marine alerts', ALERTS_AT_LAST_CHECK, 'helps']);
  assert.match(alerts.reading, /at the last NWS check/);
  assert.match(alerts.reading, /check current NWS marine alerts before leaving/);
  assert.equal(/^no marine advisory for these hours$/.test(alerts.reading), false, 'no unconditional all-clear');
  assert.match(BEST_BETS_RULE, /last NWS check, not a live one: never call the trip clear of advisories; tell them to check current NWS marine alerts before leaving/);
  assert.match((await bets()).note, /as of the last NWS check: never say the trip is clear of advisories/);
});

test('explainer: a row a gate closed or that has no rank explains nothing (no call, no reasons for one)', () => {
  const rough = build({by: (p, t) => p === 'avila' && [12, 13, 14].some(h => at(DATE, h) === t) ? ROUGH : {}});
  assert.deepEqual(factorsFor(row(rough, 'Diablo coast', DATE, 'afternoon')), []);
  assert.ok(build({ageH: 40}).rows.every(r => factorsFor(r).length === 0));
  const unchecked = buildScores({region: REGION, intel: feed(), daily: {sources: {}}, grounds: GROUNDS, targets: TARGETS, dates: [DATE], now: NOW});
  assert.ok(unchecked.rows.every(r => r.gate === 'unchecked' && factorsFor(r).length === 0));
  // Every open row is explained, and get_best_bets' calls carry exactly the rows' factors.
  assert.ok(build().rows.every(r => factorsFor(r).length === NAMES.length));
  assert.match(BEST_BETS_RULE, /what helps and anything that hurts from its factors/);
});

test('get_best_bets: the first call carries its factors, the untested ones neutral, and the whole result stays short', async () => {
  const r = await bets();
  const file = buildScores({region: REGION, intel: feed(), daily: daily(), grounds: GROUNDS, targets: TARGETS, dates: r.dates, now: NOW});
  const want = bestBets(file, {n: 3});
  assert.deepEqual(r.best_bets[0].factors, factorsFor(want[0]));
  assert.equal(r.best_bets[0].factors.find(f => f.factor === 'moon and pressure').effect, 'neutral');
  // The calm week does not fit with three full calls: the later two keep their place, hours, comfort and confidence, not their factors.
  assert.deepEqual(r.best_bets.slice(1).map(b => [b.area, b.date, b.hours, 'factors' in b]), want.slice(1).map(w => [w.area, w.date, hoursOf([w.block]), false]));
  assert.match(r.note, /what helps and anything that hurts from its factors/);
  assert.ok(JSON.stringify(r).length < RESULT_BUDGET, `${JSON.stringify(r).length} chars`);
});

test('get_best_bets: the model receives the complete result inside the engine limit, safety fields and guidance intact (checker RETURN at 74c2ea05)', async () => {
  const sca = [{event: 'Small Craft Advisory', onset: '2026-09-29T00:00:00-07:00', ends: '2026-09-29T23:00:00-07:00'}];
  const split = feed({by: (p, t) => (p === 'central' && [6, 7, 8].some(h => at(DATE, h) === t)) || (p === 'avila' && [12, 13, 14].some(h => at(DATE, h) === t)) ? ROUGH : {}});
  const cases = [['calm Morro Bay', {}, {}], ['Spanish', {}, {language: 'es'}], ['charter', {angler: 'charter'}, {}], ['kayak', {angler: 'kayak'}, {}],
    ['Port San Luis', {port: 'port-san-luis'}, {}], ['split rough', {}, {intel: split}], ['advisory tomorrow', {}, {day: daily(sca)}]];
  for (const [name, input, opts] of cases) {
    const r = await bets(input, opts);
    // What engine.ts sends parses back to the very object the tool built: nothing cut.
    assert.deepEqual(JSON.parse(sent(r)), r, `${name}: ${JSON.stringify(r).length} chars`);
    assert.ok(r.go_no_go.length === 7 && r.advisories_checked === true, name);
    if (r.best_bets.length) {
      assert.ok(r.best_bets[0].factors.length > 0, `${name}: the call is made with its reasons`);
      assert.match(r.note, /check current NWS marine alerts before leaving/, name);
    }
    if (input.port !== 'port-san-luis' && input.angler !== 'kayak') {
      assert.equal(r.bar_check, BAR_CHECK, name);
      assert.match(r.note, /A go is open water, not the bar: give bar_check word for word/, name);
    }
  }
  // The checker's probe at 74c2ea05: the calm Morro Bay week cut by the engine did not parse and lost the note.
  const calm = await bets();
  assert.ok(sent(calm).includes('"note"') && sent(calm).includes('"bar_check"'));
});

test('fitBets: cuts only best bets, later factors first, then later bets, and says so when none fit', () => {
  const bet = i => ({area: `Ground ${i}`, hours: '06:00-09:00', factors: [{factor: 'sea comfort', reading: 'x'.repeat(200)}], confidence_words: 'fairly sure'});
  const best = [bet(1), bet(2), bet(3)];
  const make = (b, cut) => ({go_no_go: [{date: DATE, call: 'go', why: ['Morro Bay coast: comfortable 06:00-18:00']}], best_bets: b, bar_check: BAR_CHECK,
    advisories_checked: true, note: b.length ? 'make one clear call' : cut ? 'did not fit' : 'no open block'});
  const size = b => JSON.stringify(make(b, false)).length;
  assert.deepEqual(fitBets(make, best, size(best)), make(best, false), 'a result that fits is unchanged');
  const lean = [best[0], ...best.slice(1).map(({factors, ...b}) => b)];
  assert.deepEqual(fitBets(make, best, size(lean)).best_bets, lean, 'the later bets lose their factors first');
  assert.deepEqual(fitBets(make, best, size(lean.slice(0, 2))).best_bets, lean.slice(0, 2), 'then later bets drop from the end');
  assert.deepEqual(fitBets(make, best, size([best[0]])).best_bets, [best[0]], 'the first bet keeps its factors');
  const none = fitBets(make, best, size([best[0]]) - 1);
  assert.deepEqual([none.best_bets, none.note], [[], 'did not fit']);
  for (const k of ['go_no_go', 'bar_check', 'advisories_checked']) assert.deepEqual(none[k], make(best, false)[k], `${k} is never cut`);
  assert.ok(fitBets(make, best).best_bets.length === 3, 'the default limit is the engine\'s, less a margin');
  // Checker RETURN at cae8e3c9: the no-bets fallback was returned unchecked. When even that is too long, a short no-call fits.
  const heavy = (b, cut) => ({...make(b, cut), port: 'morro-bay', port_name: 'Morro Bay', angler: 'small_boat', limitations: ['y'.repeat(5000)]});
  const last = fitBets(heavy, best);
  assert.ok(JSON.stringify(last).length <= TOOL_RESULT_MAX - 100, `${JSON.stringify(last).length} chars`);
  assert.deepEqual([last.port, last.port_name, last.angler, last.go_no_go, last.best_bets, last.bar_check], ['morro-bay', 'Morro Bay', 'small_boat', [], [], BAR_CHECK]);
  assert.match(last.note, /^Too much to read in one go: make no call and no best bet\. .*A go is open water, not the bar: give bar_check word for word\./);
  assert.equal(JSON.stringify(last).includes('yyyy'), false, 'nothing of the oversized fields is carried');
  const noBar = fitBets((b, cut) => { const {bar_check: _, ...r} = heavy(b, cut); return r; }, best);
  assert.equal('bar_check' in noBar || /bar_check/.test(noBar.note), false, 'no bar line without a bar check');
});

test('every get_best_bets result reaches the model whole, whatever the model sends as the date (checker RETURN at cae8e3c9)', async () => {
  const long = 'x'.repeat(4100);
  const cases = [['long date words', {date: 'Could we go on Saturday? '.repeat(145)}, {}, 'main'], ['unparsed long date', {date: long}, {}, 'main'],
    ['long charter date', {date: long, angler: 'charter'}, {}, 'main'], ['past date + long text', {date: `2020-01-01 ${long}`}, {}, 'early'],
    ['beyond horizon + long text', {date: `2026-10-20 ${long}`}, {}, 'early'], ['stale forecast + long date', {date: long}, {intel: feed({ageH: 40})}, 'early']];
  for (const [name, input, opts, branch] of cases) {
    const r = await bets(input, opts);
    assert.deepEqual(JSON.parse(sent(r)), r, `${name}: ${JSON.stringify(r).length} chars`);
    assert.equal(r.asked, input.date.slice(0, 60), `${name}: only a short echo of the date`);
    if (branch === 'main') {
      assert.equal(r.bar_check, BAR_CHECK, name);
      assert.match(r.note, /A go is open water, not the bar: give bar_check word for word/, name);
    }
  }
  assert.equal((await bets({date: `2020-01-01 ${long}`})).error, 'that date has passed');
  assert.equal((await bets({date: `2026-10-20 ${long}`})).beyond_horizon, true);
  assert.equal((await bets({date: long}, {intel: feed({ageH: 40})})).error, 'forecast not usable');
  assert.equal((await bets({date: 'Could we go on Saturday? '.repeat(145)})).date_understood, true, 'the whole date is still read');
});

// Slice 6a: "is it legal?" per trip day from the rules table (score/legal.ts over answers/rules.ts lookupRules). The rows are
// the importer's own rows from the reviewed regulation files, in node:sqlite.
const {speciesLegal, dayStatus, inSeason, isDate, seasonShut, shutDays, REEF_SPECIES} = await import('../server/advisor/score/legal.ts');
const {advisorDatabase, reviewedBy, sqliteUnavailable} = await import('./_advisor_d1.mjs');
const importer = await import('../scripts/advisor/import-rules.mjs');
const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
/** A rules database seeded by the importer at NOW (every row in review), then `fix` (SQL) applied. */
function rulesDb(fix = '') {
  const {sql, db} = advisorDatabase();
  sql.exec(importer.rulesSql(importer.importRows(NOW, reviewedBy(importer.regulationFiles(), NOW))));
  if (fix) sql.exec(fix);
  return db;
}
const REVIEWED = "UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';";
const withDb = (db, input = {}, f = {}) => TOOL_BY_NAME.get('get_best_bets').run({port: 'morro-bay', ...input}, {env: {}, contact: person(), message: {id: 'in1'}, db,
  deps: {feeds: feeds(f)}, language: 'en', settings: ON, now: NOW}).then(o => o.result);
const rule = (over = {}) => ({species_key: 'lingcod', applies_as: 'species', species_label: 'Lingcod', season_open: '2026-04-01', season_close: '2026-12-31',
  bag_limit: 2, stale: false, review_due: '2027-01-15', reviewed_at: '2026-11-14T22:08:33Z', source_url: 'https://wildlife.ca.gov/x', ...over});

test('legal: a day is open or closed only on a reviewed row before its review date; anything else is double-check', () => {
  assert.equal(dayStatus(rule(), '2026-12-31'), 'open');
  assert.equal(dayStatus(rule(), '2027-01-01'), 'closed', 'the day after the season ends');
  assert.equal(dayStatus(rule({reviewed_at: '2026-01-02T18:00:00Z'}), '2026-03-31'), 'closed');
  assert.equal(dayStatus(rule({stale: true}), '2026-12-01'), 'double_check', 'a row in review or past its review date');
  assert.equal(dayStatus(rule({review_due: '2026-12-01'}), '2026-12-02'), 'double_check', 'a trip day after the row\'s review date');
  // Checker RETURN 1 at 172c5de0 item 1: a stale row or a day past review is never a definitive closure (the source may have
  // reopened the season); it is double-check, and only the best-bets exclusion (seasonShut) stays conservative.
  const zero = {season_open: null, season_close: null, bag_limit: 0};
  for (const [over, date, why] of [[{stale: true}, '2027-01-02', 'stale, out of season'], [{review_due: '2026-12-01'}, '2027-01-02', 'past review, out of season'],
    [{stale: true}, '2026-03-31', 'stale, before the season'], [{stale: true, ...zero}, '2026-12-01', 'stale, zero bag all year'],
    [{review_due: '2026-11-30', ...zero}, '2026-12-01', 'past review, zero bag all year'], [{review_due: 'soon'}, '2026-12-01', 'unreadable review date']]) {
    assert.equal(dayStatus(rule(over), date), 'double_check', why);
    assert.equal(seasonShut(rule(over), date), why !== 'unreadable review date', `${why}: best-bets exclusion`);
  }
  // Fresh controls: the same out-of-season and zero-bag days on a reviewed, in-date row are closed (and excluded).
  for (const [over, date] of [[{}, '2027-01-02'], [{review_due: '2027-03-01'}, '2027-01-02'], [{reviewed_at: '2026-01-02T18:00:00Z'}, '2026-03-31'], [zero, '2026-12-01']]) {
    assert.equal(dayStatus(rule(over), date), 'closed', JSON.stringify([over, date]));
    assert.equal(seasonShut(rule(over), date), true);
  }
  assert.deepEqual([seasonShut(rule(), '2026-12-01'), seasonShut(rule({stale: true}), '2026-12-01'), seasonShut(null, '2026-12-01')], [false, false, false],
    'in season (stale or not) or no row: never excluded');
  // Item 2: bounds must be real calendar dates, dated bounds in order; otherwise double-check, never open or closed.
  assert.deepEqual(['2026-11-30', '2026-02-28', '2024-02-29'].map(isDate), [true, true, true]);
  assert.deepEqual(['2026-11-31', '2026-02-29', '2026-13-01', '2026-00-10', '2026-04-00', '2026-1-01', null].map(isDate), [false, false, false, false, false, false, false]);
  for (const [open, close, date] of [['2026-04-01', '2026-11-31', '2026-11-30'], ['2026-02-30', '2026-12-31', '2026-06-01'], ['2026-12-31', '2026-04-01', '2026-06-01'],
    ['2026-12-31', '2026-04-01', '2027-01-15'], ['04-01', '11-31', '2026-11-30'], ['13-01', '03-31', '2026-12-01'], ['04-01', '12-31', '2026-11-31']]) {
    assert.equal(inSeason(open, close, date), null, `${open}..${close} on ${date}`);
    assert.equal(dayStatus(rule({season_open: open, season_close: close}), date), 'double_check', `${open}..${close} on ${date}`);
    assert.equal(seasonShut(rule({season_open: open, season_close: close}), date), false, 'unreadable bounds exclude nothing by themselves');
  }
  assert.equal(dayStatus(rule({season_open: '2026-04-01', season_close: '2026-11-30'}), '2026-11-30'), 'open', 'valid control');
  assert.equal(dayStatus(rule({season_open: '02-01', season_close: '02-29', review_due: '2028-03-01'}), '2028-02-29'), 'open', 'Feb 29 is a real MM-DD bound');
  assert.equal(dayStatus(null, '2026-12-01'), 'double_check', 'no row');
  assert.equal(dayStatus(rule({season_open: null, season_close: null, bag_limit: 0}), '2026-12-01'), 'closed', 'the importer\'s closed-all-year row');
  assert.equal(dayStatus(rule({season_open: null, season_close: null}), '2026-12-01'), 'open', 'no bounds with a bag = year-round (02 data model)');
  assert.equal(dayStatus(rule({season_open: '04-01', season_close: '2026-12-31'}), '2026-12-01'), 'double_check', 'mixed forms are not read');
  assert.equal(dayStatus(rule(), 'Saturday'), 'double_check');
  // MM-DD seasons repeat every year and may wrap the new year.
  assert.deepEqual(['2026-11-01', '2027-01-15', '2027-03-31', '2027-04-01', '2026-10-31'].map(d => inSeason('11-01', '03-31', d)), [true, true, true, false, false]);
  assert.deepEqual(['2026-04-01', '2026-12-31', '2027-01-01'].map(d => inSeason('04-01', '12-31', d)), [true, true, false]);
  const l = speciesLegal([rule({species_key: 'lingcod', applies_as: 'group'}), rule()], 'lingcod', ['2026-12-30', '2026-12-31', '2027-01-01']);
  assert.deepEqual([l.closed, l.double_check, l.checked], [['2027-01-01'], undefined, '2026-11-14'], 'the species\' own row, not the group\'s; empty lists left out');
  assert.deepEqual(speciesLegal([rule({applies_as: 'group'})], 'lingcod', ['2026-12-30']).double_check, ['2026-12-30'], 'a group row is not the species\' rule');
  assert.deepEqual(speciesLegal([], 'rockfish', ['2026-12-30']), {species: 'rockfish', checked: null, double_check: ['2026-12-30']});
  assert.deepEqual(speciesLegal([rule()], 'lingcod', ['2026-12-30']), {species: 'lingcod', checked: '2026-11-14'}, 'all open: nothing listed');
  // shutDays: a day gets no best bet only when the table's seasons leave out every reef fish, stale rows included.
  const out = (species, close, over = {}) => [rule({species_key: species, season_close: close, ...over})];
  const days = ['2027-01-01', '2027-01-02', '2027-01-03'];
  assert.deepEqual([...shutDays([out('rockfish', '2027-01-01'), out('lingcod', '2026-12-31')], REEF_SPECIES, days)], ['2027-01-02', '2027-01-03'],
    'a day is shut only when every reef fish is out of season');
  assert.deepEqual([...shutDays([out('rockfish', '2026-12-31', {stale: true}), out('lingcod', '2026-12-31', {stale: true})], REEF_SPECIES, days)], days,
    'stale rows still keep out-of-season days out of best bets (while legal says double-check)');
  assert.deepEqual([...shutDays([out('rockfish', '2026-12-31'), []], REEF_SPECIES, days)], [], 'a fish with no row keeps every day');
  assert.deepEqual([...shutDays([out('rockfish', '2026-12-31'), out('lingcod', '2026-11-31')], REEF_SPECIES, days)], [], 'unreadable bounds keep every day');
  assert.deepEqual([...shutDays([], [], days)], []);
  assert.deepEqual(REEF_SPECIES, ['rockfish', 'lingcod']);
});

dbTest('get_best_bets: each reef fish\'s status per trip day from the reviewed rules table, with its checked date', async () => {
  const r = await withDb(rulesDb(REVIEWED));
  assert.deepEqual(r.legal.map(s => s.species), ['rockfish', 'lingcod']);
  for (const s of r.legal) {
    assert.deepEqual([s.closed, s.double_check], [undefined, undefined], `${s.species}: every trip day open`);
    assert.match(s.checked, /^\d{4}-\d{2}-\d{2}$/);
  }
  assert.ok(r.best_bets.length >= 1 && r.best_bets[0].factors.length > 0);
  // How to say it is in the BEST BETS rule (cached prompt), so the result keeps room for the first call.
  assert.match(BEST_BETS_RULE, /Then "is it legal\?" from get_best_bets' legal/);
  assert.match(BEST_BETS_RULE, /a day in closed is closed for that fish, so say so and never suggest fishing for it that day/);
  assert.match(BEST_BETS_RULE, /a day in double_check: say "double-check"/);
  assert.match(BEST_BETS_RULE, /any other day of dates is open by the reviewed rules table, with its checked date/);
  assert.match(BEST_BETS_RULE, /If legal_unavailable, say you could not check the rules/);
  // The importer's rows start in review: every in-season day is double-check, never open.
  const review = await withDb(rulesDb());
  for (const s of review.legal) assert.deepEqual([s.double_check, s.closed], [review.dates, undefined], s.species);
  // Every case the size test covers still reaches the model whole, with its first call's reasons, when the legal block is there.
  for (const input of [{}, {angler: 'charter'}, {port: 'port-san-luis'}, {angler: 'kayak'}]) {
    const x = await withDb(rulesDb(REVIEWED), input);
    assert.deepEqual(JSON.parse(sent(x)), x, `${JSON.stringify(input)}: ${JSON.stringify(x).length} chars`);
    assert.ok(x.legal.length === 2 && (input.angler === 'kayak' || x.best_bets[0]?.factors.length > 0), JSON.stringify(input));
  }
});

dbTest('get_best_bets: a day both reef fish are closed is never a best bet; one fish closed keeps the call; an unreadable table says so', async () => {
  const shutAfter = d => `${REVIEWED} UPDATE advisor_rules SET season_close='${d}' WHERE jurisdiction='california-central' AND species_key IN ('rockfish','lingcod');`;
  const both = await withDb(rulesDb(shutAfter(DATE)));
  assert.ok(both.best_bets.length >= 1 && both.best_bets.every(b => b.date === DATE), 'only the first day, before both close');
  for (const s of both.legal) assert.deepEqual(s.closed, both.dates.slice(1), s.species);
  assert.ok(both.go_no_go.some(d => d.date !== DATE && d.call === 'go'), 'the sea is still open on the closed days: legal, not safety, removed them');
  // The whole week closed: no best bet at all, and the note says why.
  const none = await withDb(rulesDb(shutAfter('2026-09-27')));
  assert.deepEqual(none.best_bets, []);
  assert.match(none.note, /both out of season in the rules table on these days: no best bet/);
  assert.ok(none.go_no_go.length === 7, '"can I go?" (safety) is still answered');
  // Rows still in review (the importer's own state) with the season ended: the friend says double-check, never closed, and
  // still makes no best bet on those days (checker RETURN 1 at 172c5de0 item 1).
  const inReview = `UPDATE advisor_rules SET season_close='${DATE}' WHERE jurisdiction='california-central' AND species_key IN ('rockfish','lingcod');`;
  const stale = await withDb(rulesDb(inReview));
  for (const s of stale.legal) assert.deepEqual([s.closed, s.double_check], [undefined, stale.dates], s.species);
  assert.ok(stale.best_bets.length >= 1 && stale.best_bets.every(b => b.date === DATE), 'out-of-season days excluded on stale rows too');
  const staleNone = await withDb(rulesDb(inReview.replace(DATE, '2026-09-27')));
  assert.deepEqual([staleNone.best_bets, staleNone.legal.map(s => s.closed)], [[], [undefined, undefined]]);
  assert.match(staleNone.note, /out of season in the rules table on these days: no best bet; say so from legal \(closed, or double-check/);
  // Only lingcod closed: rockfish is open, so the calls are those of the fully open week, and lingcod's closed days are listed.
  const open = await withDb(rulesDb(REVIEWED));
  const one = await withDb(rulesDb(`${REVIEWED} UPDATE advisor_rules SET season_close='2026-09-27' WHERE jurisdiction='california-central' AND species_key='lingcod';`));
  assert.deepEqual(one.best_bets, open.best_bets);
  assert.deepEqual([one.legal[0].closed, one.legal[1].closed], [undefined, one.dates]);
  // No database or a failing read: no legal block, the flag the BEST BETS rule answers, and the calls are made as before.
  const broken = {prepare() { throw Error('D1 down'); }};
  for (const db of [null, broken]) {
    const r = await withDb(db);
    assert.deepEqual(['legal' in r, r.legal_unavailable], [false, true]);
    assert.deepEqual(r.best_bets.map(b => [b.area, b.date, b.hours]), open.best_bets.map(b => [b.area, b.date, b.hours]));
  }
});

// ---- Fable F-RECHECK F05b (2026-11-29): the "day-over" honesty contract ----
// best-bets.ts:219 drops every block whose last hour has ended, so after 18:00 local safetyCalls (safety.ts:94) returns no
// entry for today and get_best_bets answers {go_no_go: [], best_bets: []} with the note "No open block on these days: say so,
// with go_no_go's reasons" - there are no reasons to give. Seen on main 8abc7dad at 19:50 PST: C01/S01/P01/ES02 ("this weekend"
// on a Sunday evening) and L01. Contract: a day whose blocks have all passed is REPORTED, not dropped.
//   go_no_go gets {date, call: 'day-over', day: 'today', why: ["today's fishing hours (06:00-18:00) have passed"]}, and the note
//   tells the friend to say so and offer tomorrow. Nothing else changes before the last block ends.
test('[F05b] get_best_bets at the 18:00 cutoff: today is day-over and the reason displays 06:00-18:00', async () => {
  const evening = Date.parse('2026-09-29T01:00:00.000Z');       // 18:00 local on DATE (PDT): the final block has just ended
  const r = await TOOL_BY_NAME.get('get_best_bets').run({port: 'morro-bay', date: 'today'}, {env: {}, contact: person(), message: {id: 'in1'}, db: null,
    deps: {feeds: feeds({})}, language: 'en', settings: ON, now: evening}).then(o => o.result);
  assert.deepEqual(r.dates, [DATE], 'the question is about today');
  assert.equal(r.best_bets.length, 0, 'no block left to bet on');
  assert.equal(r.go_no_go.length, 1, 'RED on main: go_no_go is [] - the day vanished without a word');
  assert.equal(r.go_no_go[0].date, DATE);
  assert.equal(r.go_no_go[0].call, 'day-over');
  assert.equal(r.go_no_go[0].day, 'today');
  // Using the final forecast hour's inclusive index as the close displays 17:00 instead of 18:00.
  assert.deepEqual(r.go_no_go[0].why, ["today's fishing hours (06:00-18:00) have passed"]);
  assert.match(r.note, /passed|ended|over/, 'the note names the cause instead of asking for reasons that do not exist');
  assert.doesNotMatch(r.note, /No open block on these days: say so, with go_no_go's reasons/);
});

test('[F05b] negative control: at the last instant before 18:00 today keeps its ordinary call', async () => {
  const afternoon = Date.parse('2026-09-29T00:59:59.999Z');     // 17:59:59.999 local on DATE: the final block is still open
  const r = await TOOL_BY_NAME.get('get_best_bets').run({port: 'morro-bay', date: 'today'}, {env: {}, contact: person(), message: {id: 'in1'}, db: null,
    deps: {feeds: feeds({})}, language: 'en', settings: ON, now: afternoon}).then(o => o.result);
  assert.deepEqual(r.dates, [DATE]);
  assert.equal(r.go_no_go.length, 1);
  assert.notEqual(r.go_no_go[0].call, 'day-over');
  assert.ok(['go', 'no-go', 'no-call'].includes(r.go_no_go[0].call), r.go_no_go[0].call);
});

test('[F05b] negative control: a multi-day ask on an evening reports today as day-over and tomorrow as an ordinary call', async () => {
  const evening = Date.parse('2026-09-29T02:30:00Z');
  const r = await TOOL_BY_NAME.get('get_best_bets').run({port: 'morro-bay'}, {env: {}, contact: person(), message: {id: 'in1'}, db: null,
    deps: {feeds: feeds({})}, language: 'en', settings: ON, now: evening}).then(o => o.result);
  assert.equal(r.dates[0], DATE, 'the week still starts today');
  const today = r.go_no_go.find(d => d.date === DATE), tomorrow = r.go_no_go.find(d => d.date === NEXT);
  assert.equal(today?.call, 'day-over', 'RED on main: today is missing from go_no_go');
  assert.ok(tomorrow && tomorrow.call !== 'day-over', 'tomorrow is unaffected');
});

test('[F05b] size guard: the day-over wording is conditional, so a charter ask before the first block keeps its best bets within TOOL_RESULT_MAX-100', async () => {
  const r = await TOOL_BY_NAME.get('get_best_bets').run({port: 'morro-bay', angler: 'charter'}, {env: {}, contact: person(), message: {id: 'in1'}, db: null,
    deps: {feeds: feeds({})}, language: 'en', settings: ON, now: NOW}).then(o => o.result);
  assert.ok(r.go_no_go.every(d => d.call !== 'day-over'));
  assert.doesNotMatch(r.note, /day-over/, 'no day-over text when no day is over (it costs result budget)');
  assert.ok(r.best_bets.length >= 1 && r.best_bets[0].factors.length > 0, `charter bets survived fitBets: ${JSON.stringify(r).length} chars`);
});

// ---- Fish Brain FB01 (specs 014, AGE-1996): the private card's one decision from get_best_bets, today only ----
// Contract: a go needs an open sea from this harbor AND a reef fish confirmed open today; every veto (no-go, closed,
// unreadable or unconfirmed rules, an old alert check, the day over) gives its reason and withholds the place.
const fb = await import('../server/advisor/fish-brain.ts');
const card = (db, f = {}, port = 'morro-bay', now = NOW) => fb.fishBrainToday({DB: db}, port, {feeds: feeds(f), now: () => now});

dbTest('Fish Brain FB01: a calm, checked day with reviewed open rules is a go with a public ground; every veto withholds it', async () => {
  const go = await card(rulesDb(REVIEWED));
  assert.deepEqual([go.label, go.decision, go.date, go.port, go.mode, go.recipe], ['early, unproven', 'go', DATE, 'morro-bay', 'private boat', fb.FISH_BRAIN_RECIPE]);
  assert.ok(go.where && GROUNDS.some(g => g.name === go.where.area) && go.where.factors.length > 0, JSON.stringify(go.where));
  assert.deepEqual(go.rules.map(r => [r.species, r.today]), [['rockfish', 'open'], ['lingcod', 'open']]);
  assert.equal(COORDINATE.test(JSON.stringify([go.where.area, go.where.hours, go.reasons, go.sea])), false, 'never a coordinate');
  assert.deepEqual(fb.FISH_BRAIN_PORTS.map(p => p.id), ['morro-bay', 'port-san-luis']);
  const avila = await card(rulesDb(REVIEWED), {}, 'port-san-luis');
  assert.deepEqual([avila.decision, avila.port_name], ['go', 'Port San Luis · Avila Beach']);
  assert.equal(await card(rulesDb(REVIEWED), {}, 'monterey'), null, 'only the harbors with reviewed grounds');

  const vetoes = [
    ['no rules table', await card(null), 'cannot-recommend', fb.RULES_UNREAD],
    ['rows still in review', await card(rulesDb()), 'cannot-recommend', fb.RULES_UNCONFIRMED],
    ['both reef fish closed', await card(rulesDb(`${REVIEWED} UPDATE advisor_rules SET season_close='2026-09-27' WHERE jurisdiction='california-central' AND species_key IN ('rockfish','lingcod');`)),
      'do-not-target', fb.BOTH_CLOSED],
    ['rough everywhere', await card(rulesDb(REVIEWED), {intel: feed({by: () => ROUGH})}), 'no-go', 'rough seas'],
    ['small craft advisory', await card(rulesDb(REVIEWED), {day: daily([{event: 'Small Craft Advisory', onset: '2026-09-28T00:00:00-07:00', ends: '2026-09-28T23:00:00-07:00'}])}),
      'no-go', 'Small Craft Advisory'],
    ['old alert check', await card(rulesDb(REVIEWED), {day: {sources: {}}}), 'cannot-recommend', fb.ALERTS_UNCHECKED],
    ['stale forecast', await card(rulesDb(REVIEWED), {intel: feed({ageH: 40})}), 'cannot-recommend', 'forecast not usable'],
    ['day over', await card(rulesDb(REVIEWED), {}, 'morro-bay', Date.parse('2026-09-29T01:00:00.000Z')), 'no-call', "today's fishing hours (06:00-18:00) have passed"],
  ];
  for (const [why, c, decision, reason] of vetoes) {
    assert.deepEqual([c.decision, c.reasons[0], c.where, c.label], [decision, reason, null, 'early, unproven'], why);
    // The whole veto card names no ground (Terra RETURN 1 at 816a7cb2: a go sea call's why carried the grounds and hours).
    const text = JSON.stringify(c);
    assert.ok(fb.GROUND_NAMES.length >= 2 && fb.GROUND_NAMES.every(name => !text.includes(name)), `${why}: ${text}`);
  }
  // The rules vetoes happen on an open sea: the card says so without the place.
  for (const [why, c] of vetoes.slice(0, 3)) assert.deepEqual(c.sea, {call: 'go', why: [fb.SEA_OPEN]}, why);
  assert.ok(fb.GROUND_NAMES.some(name => JSON.stringify(go).includes(name)), 'the go names its ground');
  // One fish closed keeps the go for the other, and says which fish is open.
  const one = await card(rulesDb(`${REVIEWED} UPDATE advisor_rules SET season_close='2026-09-27' WHERE jurisdiction='california-central' AND species_key='lingcod';`));
  assert.deepEqual([one.decision, one.reasons[0]], ['go', 'rockfish open today in the rules table']);
});

// ---- Fish Brain FB02 (specs 014, AGE-2058): the card and get_best_bets read the same dated inputs through the data door ----
dbTest('Fish Brain FB02: the card reads each feed once for the door and get_best_bets, and carries the door\'s dated inputs', async () => {
  const reads = [], served = feeds({});
  const c = await fb.fishBrainToday({DB: rulesDb(REVIEWED)}, 'port-san-luis', {feeds: url => { reads.push(url); return served(url); }, now: () => NOW});
  assert.equal(c.decision, 'go');
  assert.deepEqual(reads.sort(), [REGION.daily_feed, REGION.intelligence_feed].sort(), 'one read per feed: the door and the tool share it');
  const door = c.inputs;
  assert.deepEqual([door.version, door.region_id, door.date, door.precision, door.feed_region], ['fb02-door-v1', 'morro-bay', DATE, 'pilot grounds', 'morro-bay']);
  assert.deepEqual(door.inputs.map(i => i.id), ['forecast', 'marine_alerts', 'rules', 'grounds', 'relief_map']);
  assert.equal(door.inputs[0].as_of, new Date(NOW - 4 * 3_600_000).toISOString(), 'the forecast run the card scored');
  // The forecast at the points the card scores (Terra RETURN at c6dd2a70): the reef grounds' points and Avila's departure point.
  assert.deepEqual(door.inputs[0].detail.points.map(p => [p.id, p.used_for]),
    [['avila', ['reef ground', 'departure from Port San Luis · Avila Beach']], ['central', ['reef ground']]]);
  assert.deepEqual(door.inputs[2].detail.species.map(s => [s.species, s.today]), [['rockfish', 'open'], ['lingcod', 'open']], 'the rules the card decided from');
  assert.deepEqual(door.missing.map(m => m.id), ['rules_summary', 'sst', 'landings'], 'this test feed has no rules summary, SST or landings');
  // A veto card keeps the door's inputs and still names no ground.
  const veto = await card(rulesDb(REVIEWED), {intel: feed({ageH: 40})});
  assert.deepEqual([veto.decision, veto.inputs.missing.find(m => m.id === 'forecast')?.why], ['cannot-recommend', 'the forecast run is too old or its run time cannot be read']);
  assert.ok(fb.GROUND_NAMES.every(name => !JSON.stringify(veto).includes(name)));
});

// Terra RETURN at c6dd2a70: the door reports the inputs the card decides from, (1) the forecast at the points the card scores,
// not the region's default point, and (2) the rules table behind its legal call, apart from the feed's display-only summary.
/** The test feed with no forecast hours at some points (the GFS series the scorer and the door both read). */
function without(points, f = feed()) {
  const gone = new Set(points.map(p => POINTS.indexOf(p)));
  f.forecast.models.gfs_global.data = f.forecast.models.gfs_global.data.map((d, i) => gone.has(i) ? {...d, hourly: {...d.hourly, time: []}} : d);
  return f;
}
const forecastIn = c => c.inputs.inputs.find(i => i.id === 'forecast');
const forecastGaps = c => c.inputs.missing.filter(m => m.id === 'forecast').map(m => m.why);

dbTest('Fish Brain FB02: the door\'s forecast is the scored points\' forecast, whatever the region default point has', async () => {
  // The region default (north, Point Estero) has no hours; the scored points have them: current, and the card goes.
  const noDefault = await card(rulesDb(REVIEWED), {intel: without(['north'])});
  assert.deepEqual([noDefault.decision, forecastIn(noDefault).state, forecastIn(noDefault).detail.points.map(p => [p.id, p.used_for])],
    ['go', 'current', [['avila', ['reef ground']], ['central', ['reef ground', 'departure from Morro Bay']]]]);
  assert.deepEqual(forecastGaps(noDefault), []);
  // The scored points have no hours; the default point has them: no forecast input, each scored point missing, no go.
  const noScored = await card(rulesDb(REVIEWED), {intel: without(['avila', 'central'])});
  assert.equal(forecastIn(noScored), undefined);
  assert.deepEqual(forecastGaps(noScored), ['the Morro Bay & Avila forecast rates no whole fishing block left today at Off Avila: 0 of 12 hours rated (reef ground)',
    'the Morro Bay & Avila forecast rates no whole fishing block left today at Estero Bay: 0 of 12 hours rated (reef ground; departure from Morro Bay)']);
  assert.ok(noScored.decision !== 'go' && noScored.where === null, noScored.decision);
  // One scored point without hours: current at the other only, and the door says which is missing.
  const one = await card(rulesDb(REVIEWED), {intel: without(['avila'])});
  assert.deepEqual([forecastIn(one).state, forecastIn(one).detail.points.map(p => p.id), forecastGaps(one).length], ['current at 1 of 2 scored points', ['central'], 1]);
  for (const c of [noDefault, noScored, one]) assert.ok(fb.GROUND_NAMES.every(name => !JSON.stringify(c.inputs).includes(name)), 'the door names no ground');
});

dbTest('Fish Brain FB02: the door shows the rules table the card decides from, apart from the feed\'s rules summary', async () => {
  const summary = {regulations: {revision: 'test-rev', reviewed_at: '2026-09-01T00:00:00Z', valid_through: '2026-12-31', jurisdiction_id: 'california-central', review_required: []}};
  const ruleIds = c => [c.inputs.inputs.filter(i => /^rules/.test(i.id)).map(i => i.id), c.inputs.missing.filter(m => /^rules/.test(m.id)).map(m => m.id)];
  // Reviewed table, no feed summary: a go from the table, and the door says so; the summary is missing.
  const go = await card(rulesDb(REVIEWED));
  assert.deepEqual([go.decision, ...ruleIds(go)], ['go', ['rules'], ['rules_summary']]);
  assert.equal(go.inputs.inputs.find(i => i.id === 'rules').state, 'rockfish open, lingcod open');
  // A current feed summary while the table cannot be read: no go, the door's rules are missing and the summary is display only.
  const down = await card({prepare() { throw Error('D1 down'); }}, {day: {...daily(), ...summary}});
  assert.deepEqual([down.decision, down.reasons[0], ...ruleIds(down)], ['cannot-recommend', fb.RULES_UNREAD, ['rules_summary'], ['rules']]);
  assert.match(down.inputs.missing.find(m => m.id === 'rules').why, /rules table could not be read/);
  const shown = down.inputs.inputs.find(i => i.id === 'rules_summary');
  assert.deepEqual([shown.state, /display only/.test(shown.name)], ['current', true]);
  // A current feed summary while the table's rows are due for review: no go, and the door says double-check, not current.
  const due = await card(rulesDb(), {day: {...daily(), ...summary}});
  assert.deepEqual([due.decision, due.reasons[0], ...ruleIds(due)], ['cannot-recommend', fb.RULES_UNCONFIRMED, ['rules', 'rules_summary'], []]);
  assert.equal(due.inputs.inputs.find(i => i.id === 'rules').state, 'rockfish double-check, lingcod double-check');
});

// Terra RETURN at 5357459a: (1) the door rates the scored points as the scorer does (blockCoverage), so today's timestamps
// without wind or sea values are never a current forecast; (2) the door and get_best_bets decide from one rules read, so a
// failed or changed second read can never set them apart.
const BLANK = Object.fromEntries(Object.keys({...CALM, ...ROUGH}).map(k => [k, null]));
dbTest('Fish Brain FB02: a scored point with today\'s timestamps but no wind or sea values is missing, as the scorer abstains there', async () => {
  const intel = feed({by: p => p === 'avila' ? BLANK : {}});
  // Avila departs from the unrated point: no go, and the door says that point cannot be rated.
  const avila = await card(rulesDb(REVIEWED), {intel}, 'port-san-luis');
  assert.ok(avila.decision !== 'go' && avila.where === null, avila.decision);
  assert.deepEqual([forecastIn(avila).state, forecastIn(avila).detail.points.map(p => p.id)], ['current at 1 of 2 scored points', ['central']]);
  assert.deepEqual(forecastGaps(avila),
    ['the Morro Bay & Avila forecast rates no whole fishing block left today at Off Avila: 0 of 12 hours rated (reef ground; departure from Port San Luis · Avila Beach)']);
  // Morro Bay departs from the rated point: the card goes at the ground the scorer could rate, and the door says the same.
  const morro = await card(rulesDb(REVIEWED), {intel});
  assert.equal(morro.decision, 'go');
  assert.equal(GROUNDS.find(g => g.name === morro.where.area)?.point, 'central', 'the go is at the rated point');
  assert.deepEqual(forecastIn(morro).detail.points.map(p => [p.id, p.blocks_rated, p.hours_rated, p.hours]), [['central', '4 of 4', 12, 12]]);
});

/** A rules table that counts its statements; `pick(n)` gives the database for the n-th statement, or null to fail it (D1 down). */
function scripted(pick) {
  let n = 0;
  return {get count() { return n; }, prepare(q) { const db = pick(++n); if (!db) throw Error('D1 down'); return db.prepare(q); }};
}
dbTest('Fish Brain FB02: the door and get_best_bets decide from one rules read, whatever a second read would say', async () => {
  const {reefLegal} = await import('../server/advisor/fish-brain-door.ts');
  const reviewed = rulesDb(REVIEWED), closed = rulesDb(`${REVIEWED} UPDATE advisor_rules SET season_close='2026-09-27' WHERE jurisdiction='california-central' AND species_key IN ('rockfish','lingcod');`);
  const once = scripted(() => reviewed);
  await reefLegal(once, 'morro-bay', [DATE], NOW);
  const k = once.count;
  assert.ok(k > 0);
  const counted = scripted(() => reviewed);
  assert.equal((await card(counted)).decision, 'go');
  assert.equal(counted.count, k, 'one rules read per card, not one for the door and another for the tool');
  const rulesOf = c => [c.decision, c.rules?.map(r => `${r.species} ${r.today}`).join(', ') ?? null, c.inputs.inputs.find(i => i.id === 'rules')?.state ?? null,
    c.inputs.missing.some(m => m.id === 'rules')];
  // A second read would fail, or would find both fish closed: neither reaches the card, so the go and the door agree.
  for (const after of [null, closed]) {
    assert.deepEqual(rulesOf(await card(scripted(n => n <= k ? reviewed : after))), ['go', 'rockfish open, lingcod open', 'rockfish open, lingcod open', false], String(after));
  }
  // The one read fails: no go, and the door's rules are missing too (never open beside a veto).
  assert.deepEqual(rulesOf(await card(scripted(n => n <= k ? null : reviewed))), ['cannot-recommend', null, null, true]);
  // The one read finds both fish closed: do-not-target, and the door says closed.
  assert.deepEqual(rulesOf(await card(scripted(n => n <= k ? closed : reviewed))), ['do-not-target', 'rockfish closed, lingcod closed', 'rockfish closed, lingcod closed', false]);
});

// Wave 2 re (AGE-2378): the card, the door and get_best_bets read every one of a reef fish's own rows, not the first by
// label. The 2026 table's first central rockfish row is a gear rule with no season ("Descending device requirement"), which
// read open through the boat closure. Here both fish's season rows leave today out and a year-round gear row sits beside
// rockfish's, sorting first or last: no go, the door says the same, and get_best_bets offers no ground today.
dbTest('Fish Brain wave 2 re: a year-round rockfish gear row beside an out-of-season row never makes the reef card a go', async () => {
  const shut = "UPDATE advisor_rules SET season_open='10-01', season_close='12-31' WHERE jurisdiction='california-central' AND species_key IN ('rockfish','lingcod');";
  const gear = label => `CREATE TEMP TABLE gear AS SELECT * FROM advisor_rules WHERE jurisdiction='california-central' AND species_key='rockfish' LIMIT 1;
    UPDATE gear SET id=id||'-gear', species_label='${label}', season_open=NULL, season_close=NULL, bag_limit=NULL; INSERT INTO advisor_rules SELECT * FROM gear;`;
  for (const label of ['A gear rule', 'Z gear rule']) {
    const db = rulesDb(`${REVIEWED} ${shut} ${gear(label)}`);
    const c = await card(db);
    assert.deepEqual([c.decision, c.reasons[0], c.where], ['cannot-recommend', fb.RULES_UNCONFIRMED, null], label);
    assert.deepEqual(c.rules.map(r => `${r.species} ${r.today}`), ['rockfish double-check', 'lingcod closed'], label);
    assert.equal(c.inputs.inputs.find(i => i.id === 'rules').state, 'rockfish double-check, lingcod closed', label);
    const bets = await withDb(db);
    assert.deepEqual(bets.legal.map(l => [l.species, l.double_check?.includes(DATE) ?? false, l.closed?.includes(DATE) ?? false]),
      [['rockfish', true, false], ['lingcod', false, true]], label);
    assert.ok(bets.best_bets.length > 0, `${label}: October days are still offered`);
    assert.deepEqual(bets.best_bets.filter(b => b.date === DATE || b.date === NEXT), [], `${label}: no best bet on a day both seasons leave out`);
    // The nearest allowed result: the same gear row beside open seasons is a go on both fish.
    const open = await card(rulesDb(`${REVIEWED} ${gear(label)}`));
    assert.deepEqual([open.decision, open.rules.map(r => `${r.species} ${r.today}`)], ['go', ['rockfish open', 'lingcod open']], label);
    // An absent reading beside the disagreeing rows: lingcod has no row, so neither fish is confirmed open (never a go).
    const gone = await card(rulesDb(`${REVIEWED} ${shut} ${gear(label)} DELETE FROM advisor_rules WHERE species_key='lingcod';`));
    assert.deepEqual([gone.decision, gone.reasons[0], gone.where], ['cannot-recommend', fb.RULES_UNCONFIRMED, null], label);
    assert.deepEqual(gone.rules.map(r => `${r.species} ${r.today}`), ['rockfish double-check', 'lingcod double-check'], label);
    assert.equal(gone.inputs.inputs.find(i => i.id === 'rules').state, 'rockfish double-check, lingcod double-check', label);
  }
});
