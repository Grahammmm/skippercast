// [FABLE-F57] Acceptance tests for the get_best_bets result budget (replaces Fable F40 WORK 1, whose
// "best_bets[2].factors.length > 0" could never pass: three explained bets are ~2,775 chars by themselves, so every
// multi-bet result goes through fitBets' cut path and bets 2-3 lose their factors — on the real cached feeds too).
//
//  T1  honesty: the BEST BETS rule (prompts/system.ts) tells the model later bets come without factors when cut, at zero
//      result budget (RED on main b111868e: nothing told the model; the result's own cut sentence at get_best_bets.ts:121 is
//      only reachable with zero bets, and adding a note sentence costs a bet — T2 shows the budget is spent).
//      Also pins the production state: bets 2-3 have no `factors` on every multi-bet ask, both ports.
//  T1b control: no bets -> neither the "first bet has factors" sentence nor an empty-cut lie.
//  T2  budget sentinel: an all-go 7-day own-boat week keeps 3 bets with >= 100 chars to spare (F40 R1's intent; measured
//      headroom 223 compact — F40's "100" was a Python loose-separator miscount, 3800 loose = 3624 compact); a 7-day charter
//      week keeps >= 1 explained bet. Mutation hook F57_MUTATE=<n> appends n unconditional note chars and re-fits with the real
//      fitBets: n=100 stays GREEN (charter 2 -> 1 factor-less bet, tolerated), n=124 RED (own-boat floor), n=180 RED (charter 0 bets),
//      n=224 RED (own-boat 3 -> 2 bets). A literal "100-char mutation RED" is not honest on main: the real headroom is 223.
//
// Run: cd <skippercast worktree>; node --test tests/test_fable_f57_budget.mjs   (needs node_modules; reads no live data)
// Mutation: F57_MUTATE=124 node --test tests/test_fable_f57_budget.mjs          (expect T2 own-boat FAIL: headroom < 100)
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
const REGION = REGIONS['morro-bay'];
const {TOOL_BY_NAME} = await import('../server/advisor/tools/index.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');
const {TOOL_RESULT_MAX} = await import('../server/advisor/tools/tool.ts');
const ON = advisorSettings({ADVISOR_BEST_BETS: 'true'});
const LIMIT = TOOL_RESULT_MAX - 100;                      // fitBets' default budget
const CUT_RULE = 'Later best bets come without factors when the result was cut to fit one read: name them only as other days worth a look, from go_no_go, never with ground reasons.';
const {systemPrompt, BEST_BETS_RULE} = await import('../server/advisor/prompts/system.ts');

// --- fixtures (copied from tests/test_advisor_score.mjs; `days` added so a 7-day ask has a forecast for every day) ---
const DATE = '2026-09-28';
const NOW = Date.parse('2026-09-28T12:00:00Z');            // 05:00 local, before the first block
const EVENING = Date.parse('2026-09-29T01:30:00Z');        // 18:30 local on DATE: DATE is day-over
const POINTS = REGION.forecast_points.map(p => p.id);
const CALM = {wind_speed_10m: 6, wind_gusts_10m: 9, wind_direction_10m: 315, ecmwf_wind: 6, ecmwf_gust: 9, wave_height: 2, wave_period: 10, wind_wave_height: 0.3,
  wind_wave_period: 4, swell_wave_height: 2, swell_wave_period: 10, swell_wave_direction: 300, secondary_swell_wave_height: 0.5, secondary_swell_wave_direction: 200, wam: 2};
const ROUGH = {wind_speed_10m: 30, wind_gusts_10m: 38, ecmwf_wind: 30, ecmwf_gust: 38, wave_height: 12, wam: 12, wind_wave_height: 6, wind_wave_period: 5};
const UNIT = k => /direction/.test(k) ? '°' : /period/.test(k) ? 's' : /height/.test(k) ? 'ft' : 'kn';
const at = (date, h) => Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), h + 7) / 1000;
const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const onDay = (t, n) => t >= at(addDays(DATE, n), 0) && t < at(addDays(DATE, n + 1), 0);
const roughOn = days => (_, t) => days.some(n => onDay(t, n)) ? ROUGH : {};

function feed({by = () => ({}), ageH = 4, days = 8} = {}) {
  const HOURS = Array.from({length: 24 * days}, (_, i) => Date.parse('2026-09-28T00:00:00Z') / 1000 + i * 3600);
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
const daily = now => ({sources: Object.fromEntries(Object.values(REGION.marine_zones).map(z =>
  [`alerts-${z}`, {status: 'ok', checked_at: new Date(now - 1800000).toISOString(), data: {alerts: []}}]))});
const person = () => ({id: 'c1', phone_hash: 'h', phone_enc: 'ENC', web_session: null, channel: 'imessage', role: 'angler', language: 'en', status: 'active', home_port: null});
const valid = d => ({schema_version: 1, region_id: 'morro-bay', generated_at: new Date(NOW - 1800000).toISOString(), reports: [], health: {}, catch_probability: null, bite_score: null, ...d});
const feeds = (intel, now) => async url => /intelligence\.json$/.test(url) ? intel : /latest\.json$/.test(url) ? valid(daily(now)) : Promise.reject(Error('no feed'));

const MUTATE = Number(process.env.F57_MUTATE || 0);        // mutation hook: pretend someone added N unconditional note chars
async function ask(input, {now = NOW, intel = feed()} = {}) {
  const r = await TOOL_BY_NAME.get('get_best_bets').run(input, {env: {}, contact: person(), message: {id: 'in1'}, db: null,
    deps: {feeds: feeds(intel, now)}, language: 'en', settings: ON, now}).then(o => o.result);
  if (MUTATE && typeof r.note === 'string') {
    // The mutation must act where fitBets acts: re-fit the padded result with the real function and the real budget.
    const {fitBets} = await import('../server/advisor/tools/get_best_bets.ts');
    const pad = ' ' + 'x'.repeat(MUTATE - 1);
    return fitBets((bets, _cut) => ({...r, best_bets: bets, note: r.note + pad}), r.best_bets, LIMIT);
  }
  return r;
}
const size = r => JSON.stringify(r).length;
const SOL = feed({days: 4, by: (_, t) => t >= at('2026-09-30', 0) ? ROUGH : {}});   // Sol's F40-1 fixture: 4-day feed
const REAL_WEEK = feed({by: roughOn([2, 3, 6])});                                  // the cached F40 week: go go no-go no-go go go no-go

test('[F57] T1 honesty: later bets lose their factors on every multi-bet ask (production state, both ports), and the BEST BETS rule tells the model so at zero result budget', async () => {
  // The instruction lives in the system prompt, not the result: the result budget is spent (T2), a note sentence costs a bet.
  assert.ok(BEST_BETS_RULE.includes(CUT_RULE), 'BEST_BETS_RULE must name the cut-bets state');
  assert.ok(systemPrompt('en', {bestBets: true}).includes(CUT_RULE));
  assert.ok(!systemPrompt('en').includes(CUT_RULE), 'without the best-bets switch the prompt is unchanged');
  for (const port of ['avila', 'morro-bay']) {
    const r = await ask({port}, {now: EVENING, intel: SOL});
    assert.equal(r.dates.length, 7);
    assert.equal(r.go_no_go[0].call, 'day-over');
    assert.equal(r.best_bets.length, 3, `${port}: three bets`);
    assert.ok(r.best_bets[0].factors.length > 0, `${port}: the first bet keeps its factors`);
    assert.equal(r.best_bets[1].factors, undefined, `${port}: the second bet was cut (production state, not an artefact)`);
    assert.equal(r.best_bets[2].factors, undefined, `${port}: the third bet was cut`);
    assert.ok(!/did not fit/.test(r.note), `${port}: the zero-bet sentence does not appear with bets present`);
    assert.ok(size(r) <= LIMIT, `${port}: ${size(r)} chars`);
  }
});

test('[F57] T1b control: with no open block there is no bet and the note says so (no cut text)', async () => {
  const r = await ask({port: 'morro-bay'}, {intel: feed({by: () => ROUGH})});
  assert.equal(r.best_bets.length, 0);
  assert.ok(!/did not fit|cut to fit/.test(r.note));
  assert.ok(/No open block/.test(r.note), r.note);
  assert.ok(size(r) <= LIMIT);
});

test('[F57] T2 budget sentinel: an all-go 7-day own-boat week keeps three bets with >= 100 chars to spare (F57_MUTATE=124 -> RED)', async () => {
  const r = await ask({port: 'morro-bay'}, {intel: feed()});
  assert.deepEqual(r.go_no_go.map(g => g.call), Array(7).fill('go'));
  assert.equal(r.best_bets.length, 3, `all-go week must keep three bets: ${size(r)} chars, bets=${r.best_bets.length}`);
  assert.ok(r.best_bets[0].factors.length > 0);
  assert.ok(size(r) <= LIMIT - 100, `headroom floor: ${size(r)} chars, ${LIMIT - size(r)} to spare (< 100: the next unconditional note sentence costs a bet)`);
  console.log(`F57 T2 own-boat all-go 7-day: ${size(r)} chars, headroom ${LIMIT - size(r)}`);
});

test('[F57] T2 budget sentinel: a 7-day charter week keeps at least one explained bet within the budget', async () => {
  const r = await ask({port: 'morro-bay', angler: 'charter'}, {intel: REAL_WEEK});
  assert.ok(r.go_no_go.every(g => g.call === 'captain-decides'));
  assert.ok(r.best_bets.length >= 1, 'one call to book');
  assert.ok(r.best_bets[0].factors.length > 0, 'the booked call has its reasons');
  assert.ok(size(r) <= LIMIT, `${size(r)} chars`);
  console.log(`F57 T2 charter 7-day: ${size(r)} chars, bets ${r.best_bets.length}, headroom ${LIMIT - size(r)}`);
});
