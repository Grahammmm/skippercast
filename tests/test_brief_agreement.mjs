// Synthetic dual-model feeds; values invented. Goldens captured from unchanged main.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile, mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {rendererPlugins} from './helpers/esbuild-url.mjs';
import {boatVerdict, profileVerdict} from '../web/brief/verdict.ts';
export const TZ = 'America/Los_Angeles', NOW = new Date('2026-10-13T12:00:00Z');
// The noon sample supplies the gust for the final 11 am hour.
const TIMES = Array.from({length: 5}, (_, i) => Date.parse('2026-10-13T15:00:00Z') / 1000 + i * 3600);
export const brief = (over = {}) => ({profile: 'boat', date: '2026-10-13', sunrise: '2026-10-13T14:10:00Z', sunset: null, alerts: [], missing: [], bar: null, ...over});
export function forecast({wind = 6, other = wind, sea = 2.5, wam = sea, age = 4, drop = [], partial = false} = {}) {
  const series = values => ({utc_offset_seconds: 0, hourly_units: {time: 'unixtime', ...Object.fromEntries(Object.keys(values).map(k => [k, k.includes('period') ? 's' : k.includes('direction') ? '°' : k.includes('height') ? 'ft' : 'kn']))},
    hourly: {time: TIMES, ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Array.isArray(v) ? [...v, v.at(-1)] : TIMES.map(() => v)]))}});
  const run = data => ({issued: NOW.getTime() / 1000 - age * 3600, end: TIMES.at(-1), data: series(data)});
  const models = {gfs_global: run({wind_speed_10m: wind, wind_gusts_10m: wind + 3, wind_direction_10m: 315}),
    ncep_gfswave016: run({wave_height: sea, wave_period: 11, wind_wave_height: 0.3, wind_wave_period: 4, swell_wave_height: 2, swell_wave_period: 11, swell_wave_direction: 300, secondary_swell_wave_height: 0.5, secondary_swell_wave_direction: 200}),
    ecmwf_ifs025: run({wind_speed_10m: other, wind_gusts_10m: wind + 3}), ecmwf_wam: run({wave_height: partial ? [wam, wam, null, null] : wam})};
  for (const id of drop) delete models[id];
  return {region: 'synthetic', retrieved: NOW.getTime(), point: {id: 'synthetic', lat: 36, lon: -122}, models};
}
export const generated = i => forecast({wind: 3 + i % 25, other: 2 + i % 19, sea: 1 + i % 8, wam: 1 + i % 6, age: i % 3 ? 4 : 20, drop: i % 7 ? [] : ['ecmwf_ifs025']});
export const numbers = v => [v.verdict, v.limit, v.held, v.window, v.score];

const GOLDENS = [["marginal","Wind to 3 kt and seas to 1 ft through noon.","Held at Marginal: forecast detail is partial; the forecast run is 20 h old.","8 am\u2013noon",6.9],["comfortable","Wind to 4 kt and seas to 2 ft through noon.",null,"8 am\u2013noon",9.7],["comfortable","Wind to 5 kt and seas to 3 ft through noon.",null,"8 am\u2013noon",8.8],["marginal","Wind to 6 kt and seas to 4 ft through noon.","Held at Marginal: the forecast run is 20 h old.","8 am\u2013noon",8],["comfortable","Wind to 7 kt and seas to 5 ft through noon.",null,"8 am\u2013noon",7.1],["marginal","6 ft seas at 11 s at 8 am.",null,"8 am\u2013noon",6.3],["marginal","7 ft seas at 11 s at 8 am.",null,"8 am\u2013noon",5.4],["marginal","8 ft seas at 11 s at 8 am.",null,"8 am\u2013noon",4.6],["comfortable","Wind to 11 kt and seas to 3 ft through noon.",null,"8 am\u2013noon",7.3],["marginal","12 kt wind gusting 15 at 8 am.",null,"8 am\u2013noon",6.7],["marginal","13 kt wind gusting 16 at 8 am, with 5 ft seas.",null,"8 am\u2013noon",6],["marginal","14 kt wind gusting 17 at 8 am, with 6 ft seas.",null,"8 am\u2013noon",5.4],["marginal","15 kt wind gusting 18 at 8 am, with 5 ft seas at 11 s.",null,"8 am\u2013noon",5.4],["marginal","16 kt wind gusting 19 at 8 am, with 6 ft seas at 11 s.",null,"8 am\u2013noon",4.7],["marginal","17 kt wind gusting 20 at 8 am, with 7 ft seas at 11 s.",null,"8 am\u2013noon",4.1],["rough","8 ft seas at 11 s at 8 am, with 18 kt wind gusting 21.",null,"8 am\u2013noon",3.4],["marginal","19 kt wind gusting 22 at 8 am, with 5 ft seas.",null,"8 am\u2013noon",4.1],["rough","20 kt wind gusting 23 at 8 am, with 6 ft seas.",null,"8 am\u2013noon",3.5],["marginal","21 kt wind gusting 24 at 8 am.",null,"8 am\u2013noon",4.1],["rough","22 kt wind gusting 25 at 8 am.",null,"8 am\u2013noon",3.5],["rough","23 kt wind gusting 26 at 8 am, with 5 ft seas at 11 s.",null,"8 am\u2013noon",2.8],["rough","24 kt wind gusting 27 at 8 am, with 6 ft seas at 11 s.",null,"8 am\u2013noon",2.2],["rough","25 kt wind gusting 28 at 8 am, with 7 ft seas at 11 s.",null,"8 am\u2013noon",1.5],["rough","26 kt wind gusting 29 at 8 am, with 8 ft seas at 11 s.",null,"8 am\u2013noon",0.9],["rough","27 kt wind gusting 30 at 8 am.",null,"8 am\u2013noon",2.6],["marginal","Wind to 8 kt and seas to 2 ft through noon.","Held at Marginal: forecast detail is partial.","8 am\u2013noon",6.9],["marginal","Wind to 9 kt and seas to 3 ft through noon.","Held at Marginal: forecast detail is partial.","8 am\u2013noon",6.9],["marginal","Wind to 10 kt and seas to 4 ft through noon.","Held at Marginal: forecast detail is partial; the forecast run is 20 h old.","8 am\u2013noon",6.9],["marginal","Wind to 6 kt and seas to 5 ft through noon.","Held at Marginal: forecast detail is partial.","8 am\u2013noon",6.9],["marginal","6 ft seas at 11 s at 8 am.",null,"8 am\u2013noon",5.9],["marginal","7 ft seas at 11 s at 8 am, with 13 kt wind.",null,"8 am\u2013noon",5.1],["marginal","8 ft seas at 11 s at 8 am, with 14 kt wind.",null,"8 am\u2013noon",4.2],["marginal","15 kt wind at 8 am.",null,"8 am\u2013noon",6.5],["marginal","16 kt wind at 8 am.",null,"8 am\u2013noon",5.9],["marginal","17 kt wind at 8 am, with 5 ft seas.",null,"8 am\u2013noon",5.2],["marginal","6 ft seas at 8 am, with 13 kt wind gusting 16.",null,"8 am\u2013noon",5.6],["marginal","19 kt wind at 8 am, with 5 ft seas at 11 s.",null,"8 am\u2013noon",4.6],["marginal","20 kt wind at 8 am, with 6 ft seas at 11 s.",null,"8 am\u2013noon",4],["marginal","7 ft seas at 11 s at 8 am, with 16 kt wind gusting 19.",null,"8 am\u2013noon",4.4],["rough","8 ft seas at 11 s at 8 am, with 17 kt wind gusting 20.",null,"8 am\u2013noon",3.6],["marginal","18 kt wind gusting 21 at 8 am, with 5 ft seas.",null,"8 am\u2013noon",4.4],["rough","19 kt wind gusting 22 at 8 am, with 6 ft seas.",null,"8 am\u2013noon",3.8],["marginal","20 kt wind gusting 23 at 8 am.",null,"8 am\u2013noon",4.4],["rough","21 kt wind gusting 24 at 8 am.",null,"8 am\u2013noon",3.8],["rough","22 kt wind gusting 25 at 8 am, with 5 ft seas at 11 s.",null,"8 am\u2013noon",3.1],["rough","23 kt wind gusting 26 at 8 am, with 6 ft seas at 11 s.",null,"8 am\u2013noon",2.5],["rough","24 kt wind gusting 27 at 8 am, with 7 ft seas at 11 s.",null,"8 am\u2013noon",1.9],["rough","25 kt wind gusting 28 at 8 am, with 8 ft seas at 11 s.",null,"8 am\u2013noon",1.2],["rough","26 kt wind gusting 29 at 8 am.",null,"8 am\u2013noon",3],["rough","27 kt wind gusting 30 at 8 am.",null,"8 am\u2013noon",2.5]];

import {modelAgreement} from '../web/brief/agreement.ts';
const row = (ms, wind = 2, sea = 0.4) => ({ms, hour: {wind: 0, other_wind: wind, sea: 0, other_sea: sea}});
test('raw boundaries, missing and zero readings, empty rows and normalized worst-hour ties', () => {
  for (const [w, s, state] of [[4, 1, 'agree'], [4.1, 1, 'differ'], [4, 1.1, 'differ'], [0.1 + 0.2, 0, 'agree'], [4.01, 0, 'differ']]) assert.equal(modelAgreement([row(1, w, s)]).state, state);
  assert.equal(modelAgreement([]).state, 'none');
  for (const missing of [null, undefined, NaN, Infinity]) for (const field of ['wind', 'other_wind', 'sea', 'other_sea']) {
    const r = row(1); r.hour[field] = missing;
    assert.equal(modelAgreement([r]).state, 'one-model');
    assert.equal(modelAgreement([r, row(2)]).state, 'partial');
  }
  assert.equal(modelAgreement([row(1, 0, 0)]).state, 'agree');
  const rows = [row(1, 8, 0), row(2, 0, 2), row(3, 2, 0.4)];
  const a = modelAgreement(rows);
  assert.deepEqual(modelAgreement([rows[2], rows[1], rows[0], row(1, 99, 99)]), a);
  assert.equal(a.worst.ms, 1); assert.equal(a.differing, 2); assert.deepEqual(a.gap, {wind: 8, sea: 2});
});
test('calm but differing and rough but agreeing do not collapse into one output', () => {
  const f = forecast({other: [6, 1, 6, 6]});
  const a = boatVerdict(brief(), f, NOW, TZ), b = boatVerdict(brief(), forecast(), NOW, TZ);
  assert.equal(a.verdict, 'comfortable'); assert.equal(a.agreement.state, 'differ');
  assert.deepEqual(numbers(a), numbers(b));
  const rough = boatVerdict(brief(), forecast({wind: 30}), NOW, TZ);
  assert.equal(rough.verdict, 'rough'); assert.equal(rough.agreement.state, 'agree');
});
test('50 unchanged-main goldens preserve verdict, limit, held, window and score', () => {
  for (let i = 0; i < 50; i++) assert.deepEqual(numbers(boatVerdict(brief(), generated(i), NOW, TZ)), GOLDENS[i], `feed ${i}`);
});
let mod;
async function load() {
  if (mod) return mod;
  const out = join(await mkdtemp(join(tmpdir(), 'agreement-')), 'view.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export * from './web/brief/Brief.tsx';
    export {regionInfo} from './web/app/App.tsx';
    export {profile, hour, day} from './web/state.ts';
    import {render as renderString} from 'preact-render-to-string'; import {admitBriefFixture} from './tests/helpers/settled-brief.ts';
      // SC1722-02: the fixture's sources (set on the raw signals) are admitted as one settled snapshot before each render.
      export function render(...args) { admitBriefFixture(); return renderString(...args); } export {h} from 'preact';`},
    bundle: true, platform: 'node', format: 'esm', outfile: out, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact', plugins: rendererPlugins});
  mod = await import(pathToFileURL(out).href); return mod;
}
test('Brief view templates, disclosure, missing/expired/stale suppression and region supersession', async () => {
  const m = await load();
  m.regionInfo.value = {id: 'synthetic', name: 'Synthetic', center: [36, -122], timezone: TZ};
  m.dailyFeed.value = {schema_version: 1, region_id: 'synthetic', sources: {}};
  m.hour.value = '2026-10-13T15:00Z'; m.profile.value = 'boat'; m.day.value = null;
  const render = f => { m.regionalForecast.value = f; return m.render(m.h(m.Verdict, {now: NOW})); };
  const text = html => /data-agreement="[^"]+">([^<]*)/.exec(html)?.[1] ?? '';
  const states = [];
  try {
    let html = render(forecast({other: 4, wam: 2.1})); states.push(html);
    assert.equal(text(html), 'Models agree through noon: wind within 2 kn, seas within 0.4 ft.');
    assert.ok(html.indexOf('app-verdict-limit') < html.indexOf('app-verdict-models'));
    html = render(forecast({other: [6, 1, 6, 6]})); states.push(html);
    assert.equal(text(html), 'Models differ at 9 am: wind 5 kn apart, seas 0 ft apart.');
    assert.match(html, /<details class="app-verdict-models-detail"><summary>Model readings<\/summary>NOAA 6 kn, ECMWF 1 kn; NOAA 2.5 ft, ECMWF 2.5 ft\.<\/details>/);
    assert.match(render(forecast({other: 1})), /\(4 of 4 hours\)/);
    html = render(forecast({partial: true})); states.push(html);
    assert.equal(text(html), 'Models compared for 2 of 4 hours; they agree on those.');
    html = render(forecast({drop: ['ecmwf_ifs025']})); states.push(html);
    assert.equal(text(html), 'One model only for this window.');
    for (const opts of [{}, {partial: true}, {other: 1}, {drop: ['ecmwf_ifs025']}]) {
      render(forecast({...opts, age: 4}));
      const old = forecast({...opts, age: 20}); html = render(old);
      assert.ok(!/data-agreement="(?:agree|partial)"/.test(html));
      if (opts.other) assert.match(html, /data-agreement="differ"/);
      assert.match(boatVerdict(brief(), old, NOW, TZ).held, /20 h old/);
    }
    const expired = forecast(); expired.models.ecmwf_ifs025.issued = NOW.getTime() / 1000 - 37 * 3600;
    assert.equal(text(render(expired)), 'One model only for this window.');
    assert.equal(text(render(null)), ''); assert.equal(boatVerdict(brief(), null, NOW, TZ).agreement, null);
    const blank = row(1); Object.keys(blank.hour).forEach(k => blank.hour[k] = null);
    assert.equal(modelAgreement([blank]).state, 'one-model');
    for (const p of ['shore', 'spear', 'kayak']) {
      m.profile.value = p; assert.equal(profileVerdict(brief({profile: p}), NOW, TZ).agreement, null);
      assert.equal(text(render(forecast())), '');
    }
    m.profile.value = 'boat'; render(forecast({other: 1}));
    m.regionInfo.value = {id: 'next-region', timezone: TZ, center: [35, -121]};
    const pending = [];
    const request = m.ensureRegionalForecast('next-region', null, () => new Promise(resolve => pending.push(resolve)), 'https://example.test/');
    assert.equal(text(m.render(m.h(m.Verdict, {now: NOW}))), '', 'previous region is cleared while loading');
    const newer = m.ensureRegionalForecast('newest-region', null, async () => ({ok: false}), 'https://example.test/');
    await newer; pending[0]({ok: false}); await request;
    assert.equal(text(m.render(m.h(m.Verdict, {now: NOW}))), '', 'superseded result cannot restore an old line');
    for (const html of states) {
      assert.doesNotMatch(text(html), /confiden|probab|likel|chance|odds|bite|\bgo\b|\b(high|low|moderate)\b|%/i);
      assert.doesNotMatch(html.replace(/<details class="app-verdict-models-detail">.*?<\/details>/g, ''), /GFS|ECMWF/);
    }
    const source = await readFile(new URL('../web/brief/agreement.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /confiden|probab|likel|chance|odds|bite|\b(high|low|moderate)\b|%/i);
  } finally { m.regionInfo.value = null; m.dailyFeed.value = null; m.regionalForecast.value = null; m.hour.value = null; m.profile.value = 'boat'; }
});

import {createHash} from 'node:crypto';
// AGE-10166: pair-specific period evidence and end-stamped gusts. All 50 agreement goldens above are unchanged.
// Re-pinned for BF-stale-never-calmer: RUN_STALE_MS/RUN_MAX_MS read score.ts FORECAST_AGE (same 18 h/36 h) and a run over 1 h ahead is unusable.
// Re-pinned for SC1938-12: seas wording rounds the printed maximum up (up1).
// BF-spanish-app: expose epoch window bounds for locale display; the 50 rating goldens above stay unchanged.
// Re-pinned for SC0452-09: the verdict's reason sentences moved to web/brief/verdict-copy.ts (catalogue templates, a language argument); the 50 rating goldens above stay unchanged.
// #1762 R2: local() reads the shared table of local hours (date-format.ts zonedHour; tests/test_intl_formatters.mjs checks it
// against this very formatter); exactly that import and that body are put back to their old bytes before hashing, so any other verdict change still breaks the pin.
const SC1407_04 = [
  ["import {zonedHour} from '../../packages/coast/src/date-format.ts';\n", ''],
  ["  const {day: date, hour} = zonedHour(ms, tz);\n  return {date, hour};\n",
    "  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'})\n    .formatToParts(new Date(ms)).map(p => [p.type, p.value]));\n  return {date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour)};\n"],
];
test('verdict source outside agreement additions is unchanged', async () => {
  let source = await readFile(new URL('../web/brief/verdict.ts', import.meta.url), 'utf8');
  // AGE-9073: Restore only the exact old run-admission plumbing before hashing. The Conditions test checks the shared predicate at both boundaries.
  for (const [now, before] of [
    ["import {forecastRunUsable, type ConditionsForecast, type ModelRun} from '../conditions.ts';", "import type {ConditionsForecast, ModelRun} from '../conditions.ts';"],
    ['forecastRunUsable(run as ModelRun | undefined, now)', 'usable(run as ModelRun | undefined, now)'],
    ['export const RUN_STALE_MS = FORECAST_AGE.holdHours * HOUR;\n', 'export const RUN_STALE_MS = FORECAST_AGE.holdHours * HOUR;\n/** A model run older than this is not used at all (v1\'s usable rule, dist/morning-outlook.js). */\nexport const RUN_MAX_MS = FORECAST_AGE.dropHours * HOUR;\n'],
    ['/**\n * The hours these timestamps span', 'const usable = (run: ModelRun | undefined, now: Date): run is ModelRun => !!run && finite(run.issued) && now.getTime() - run.issued * 1000 <= RUN_MAX_MS && run.issued * 1000 - now.getTime() <= HOUR;\n\n/**\n * The hours these timestamps span'],
  ]) {
    assert.equal(source.split(now).length, 2, `exactly one ${JSON.stringify(now)}`);
    source = source.replace(now, () => before);
  }
  for (const [now, before] of SC1407_04) {
    assert.equal(source.split(now).length, 2, `exactly one ${JSON.stringify(now.slice(0, 40))}`);
    source = source.replace(now, () => before);
  }
  assert.doesNotMatch(source, /zonedHour|date-format/);
  // SC1222-05: only the explicit unit argument changed in the long-period hold.
  assert.equal(source.split('longPeriodHour(rated, tz, lang, u)').length, 2);
  source = source.replace('longPeriodHour(rated, tz, lang, u)', 'longPeriodHour(rated, tz, lang)');
  // K-23: only a trip from the beach changed: its notices are named first and a missing land-zone check is said. Boat's code is untouched.
  for (const [now, before] of [["import {airAlert, beachAlert, bySeriousness} from '../../packages/coast/src/alert-order.ts';\n", "import {bySeriousness} from '../../packages/coast/src/alert-order.ts';\n"],
    [/\/\*\* K-23: the line it adds[^\n]*\nexport const LAND_CHECK_MISSING = [^\n]*\n/, ''], [/  \/\*\* K-23: what a trip from the beach reads[^\n]*\n  readonly notices\?: string;\n/, ''], [/\/\*\* K-23: every surf, beach and coastal flood notice[\s\S]*?\n\}\n\n/, ''], [/\/\*\*\n \* K-23: the hours each beach notice covers[\s\S]*?\n\}\n\n/, ''], [/\/\*\* K-23: the beach notices in force now[\s\S]*?\n\}\n\n/, ''],
    [/  \/\/ A freeze or cold notice[^\n]*\n  const notices = [^\n]*\n  const others = [^\n]*\n/, ''], ['return {...first, verdict: ', 'return {verdict: '], ['return {...first, verdict,', 'return {verdict,'], ['if (others.length) limit = alertSentence(others,', 'if (alert) limit = alertSentence(brief.alerts,'],
    [/  if \(brief\.missing\.includes\(LAND_CHECK_MISSING\)\) reasons[^\n]*\n/, ''], ['else if (!others.length && ', 'else if (!alert && '],
    ['import {hazardEndMs, hazardStartMs} from', 'import {hazardStartMs} from'], [/  \/\/ The hours of a notice that is over by the hour asked about[^\n]*\n  const from = new Date\([^\n]*\n/, ''], ['brief.sunset, from);', 'brief.sunset, now);']]) {
    assert.notEqual(source.search(now instanceof RegExp ? now : now.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), -1, String(now)); source = source.replace(now, before);
  }
  // AGE-5688: only the alert sentence changed: the most serious alert leads, with its start when it is later.
  for (const [added, before] of [[/import \{(?:hazardStartMs|bySeriousness)\}.*\n/g, ''], [/\/\*\*\n \* The most serious alert leads\.[\s\S]*?\n\}\n\n/g, ''],
    [/alertSentence\(brief\.alerts, [^\n]*, limit\);/g, 'c.alert(alert.event, limit);']]) {
    assert.ok(added.test(source), String(added)); source = source.replace(added, before);
  }
  // AGE-3645: only the lists of hours changed: they hold every hour any scored model has, and a morning no list finishes counts the rest as missing.
  for (const [added, before] of [[/\/\*\*\n \* The hours these timestamps span[\s\S]*?\n\}\n\n/g, ''],
    [/  const listed = [^\n]*\n  \/\/ Any wind model[^\n]*\n  const windy = [^\n]*\n  const times = [^\n]*\n/g, "  const clock = (runs.gfs_global ?? runs.ecmwf_ifs025)?.data as {hourly?: {time?: unknown}} | undefined;\n  const times = Array.isArray(clock?.hourly?.time) ? (clock!.hourly!.time as unknown[]).filter(finite).map(t => t * 1000) : [];\n"],
    [/ \* The hours have no gaps, and a morning runs to noon[^\n]*\n/g, ''],
    [/  const filled = [\s\S]*?\n  \};\n/g, ''],
    [/  if \(morning\.length\) \{\n[\s\S]*?\n  \}\n/g, "  if (morning.length) return {hours: morning, label: label(morning, 'noon'), covered: true, bounds: [morning[0]!, morning[0]! + (WINDOW_END_HOUR - local(morning[0]!, tz).hour) * HOUR]};\n"],
    [/hours: on\.length \? filled\(on, on\.at\(-1\)!\) : on, /g, 'hours: on, '],
    [/  const rows = hours\.map\(ms => \{ const hour = [^\n]*\n/g, "  const rows = hours.map(ms => ({ms, hour: byMs.get(ms)!, grade: GRADE[byMs.get(ms)!.verdict] ?? 'unknown' as DayVerdict}));\n"]]) {
    assert.equal(source.match(added)?.length, 1, String(added)); source = source.replace(added, () => before);
  }
  const stripped = source.replace(/, agreement: (?:staleAgreement \? null : agreement|null)/g, '').split('\n').filter(line => !/agreement|Agreement/.test(line)).join('\n');
  assert.equal(createHash('sha256').update(stripped).digest('hex'), '01b770320d47db1aeb2b75b89396a39a437c0dbc1d65f62326c3fab563549f17');
});
