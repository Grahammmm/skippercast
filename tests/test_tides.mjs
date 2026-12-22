// FE-33: the brief's tide trend and sparkline (web/tides.ts, web/brief/TideSpark.tsx).
// These tests pin web/tides.ts over a synthetic six-minute curve on the
// fixture coast report, then render the sparkline. The day's counts are the
// ones packages/coast ui/briefing.ts gave before it was removed (76a5d20d9a6).
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import fixture from './fixtures/coast/skippercast-report.json' with {type: 'json'};
import {rendererPlugins} from './helpers/esbuild-url.mjs';

const {tideTrend, sparkArgs, TIDE_UNAVAILABLE, TIDE_NO_CURVE, TIDE_COLOUR} = await import('../web/tides.ts');
const {chart} = await import('../packages/coast/src/charts/series.ts');
const {slo} = await import('../packages/coast/src/counties.ts');
const {buildCoastBrief} = await import('../web/brief/model.ts');

const ROOT = new URL('..', import.meta.url).pathname;
const MIN = 60_000;
const now = new Date(Date.parse(fixture.generatedAt) + 10 * MIN);
const date = '2026-10-08';
const iso = ms => new Date(ms).toISOString();
const curve = (start, heights, stepMin = 6) => heights.map((heightFt, i) => ({at: iso(Date.parse(start) + i * stepMin * MIN), heightFt}));

// Synthetic: a semidiurnal sine every six minutes over the local day (07:00Z to 07:00Z), with a flat stand at 18:00Z.
const DAY0 = Date.parse('2026-10-08T07:00:00Z');
const synthetic = Array.from({length: 241}, (_, i) => {
  const t = DAY0 + i * 6 * MIN, stand = t >= Date.parse('2026-10-08T18:00:00Z') && t <= Date.parse('2026-10-08T18:30:00Z');
  return {at: iso(t), heightFt: stand ? 2.5 : 3 + 2 * Math.sin(2 * Math.PI * (t - DAY0) / (12.42 * 60 * MIN))};
});
const report = {...fixture, tides: synthetic};

test('acceptance 1: Rising, Falling or Turning by the 15-minute rule', () => {
  const start = '2026-10-08T18:00:00Z';
  assert.equal(tideTrend(curve(start, [1, 1.1]), start), 'Rising');
  assert.equal(tideTrend(curve(start, [1, 0.9]), start), 'Falling');
  assert.equal(tideTrend(curve(start, [1, 1.004]), start), 'Turning', 'a change under 0.005 ft');
  assert.equal(tideTrend(curve(start, [1, 1.006]), start), 'Rising');
  assert.equal(tideTrend(curve(start, [1, 1.1], 15), start), 'Rising', 'the next point at exactly 15 minutes counts');
  assert.equal(tideTrend(curve(start, [1, 1.1], 16), start), null, 'a coarser curve gives no trend');
  assert.equal(tideTrend(curve(start, [1, 1.1]), Date.parse(start) + 4 * MIN), 'Rising', 'the selected time may sit 4 minutes off a point');
  assert.equal(tideTrend(curve(start, [1, 1.1, 1.2]), Date.parse(start) - 5 * MIN), null, 'no point within 4 minutes');
  assert.equal(tideTrend(curve(start, [1, 1.1]), iso(Date.parse(start) + 6 * MIN)), null, 'the last point has no next one');
  assert.equal(tideTrend([], start), null);
  assert.equal(tideTrend(curve(start, [1, 1.1]), 'not a time'), null);
});

test('the trend over a whole day of the curve', () => {
  const {tides} = buildCoastBrief({report, county: slo, areaId: 'central', profile: 'boat', date, now});
  assert.equal(tides.length, synthetic.length - 1, 'the next midnight is the next day');
  const kinds = {};
  for (const point of synthetic) for (const offset of [0, 3, 5]) {
    const kind = tideTrend(tides, iso(Date.parse(point.at) + offset * MIN)) ?? 'none';
    kinds[kind] = (kinds[kind] ?? 0) + 1;
  }
  assert.deepEqual(kinds, {Rising: 314, Turning: 39, Falling: 363, none: 7});
});

test('the tide tile leads its detail with the trend, then the station and reference level', () => {
  // Cambria (north) has no harbour bar, so the detail carries no bar band (tests/test_bar_conditions.mjs covers Morro Bay).
  const brief = at => buildCoastBrief({report, county: slo, areaId: 'north', profile: 'boat', date, now, at});
  const tile = at => brief(at).tiles.find(t => t.id === 'tide');
  assert.equal(tile('2026-10-08T18:06:00.000Z').detail, `Turning · ${slo.tideStation.name} · MLLW`);
  assert.match(tile('2026-10-08T08:00:00.000Z').detail, new RegExp(`^(Rising|Falling) · ${slo.tideStation.name} · MLLW$`));
  // The fixture's own curve is hourly: no trend, the detail keeps the station and datum.
  assert.equal(buildCoastBrief({report: fixture, county: slo, areaId: 'north', profile: 'boat', date, now, at: '2026-10-08T21:00:00.000Z'}).tiles.find(t => t.id === 'tide').detail, `${slo.tideStation.name} · MLLW`);
});

test('the sparkline is chart() in mini mode over the day with night shading', () => {
  const at = '2026-10-08T21:00:00.000Z', brief = buildCoastBrief({report, county: slo, areaId: 'central', profile: 'boat', date, now, at});
  const args = sparkArgs(brief, at, slo.timezone);
  assert.equal(args[0][0].color, TIDE_COLOUR);
  assert.equal(args[0][0].unit, 'ft MLLW');
  assert.equal(args[5].mini, true);
  assert.ok(args[5].sunrise && args[5].sunset, 'night shading from the day\'s sunrise and sunset');
  const heights = [...brief.tides, ...brief.tideEvents].map(p => p.heightFt);
  assert.deepEqual(args, [[{label: 'Tide', unit: 'ft MLLW', color: 'var(--coast-amber)', points: brief.tides.map(p => ({at: p.at, value: p.heightFt})),
    gapMs: 15 * MIN, min: Math.min(...heights), max: Math.max(...heights) + 0.3}],
  brief.tides[0].at, brief.tides.at(-1).at, at, slo.timezone, {mini: true, sunrise: brief.sunrise, sunset: brief.sunset}]);
  assert.match(chart(...args), /style="stroke:var\(--coast-amber\)"/);
});

test('acceptance 2: fewer than two points give no sparkline and read "Tide series unavailable"', () => {
  const day = {tides: [], tideEvents: [], tideDatum: 'MLLW', sunrise: null, sunset: null};
  assert.equal(sparkArgs(day, '2026-10-08T21:00:00Z', slo.timezone), null);
  assert.equal(sparkArgs({...day, tides: [{at: '2026-10-08T21:00:00Z', heightFt: 3}]}, '2026-10-08T21:00:00Z', slo.timezone), null);
});

let mod;
async function load() {
  if (mod) return mod;
  const out = join(await mkdtemp(join(tmpdir(), 'tides-')), 'tides.mjs');
  await build({
    stdin: {resolveDir: ROOT, loader: 'ts', contents: `
      export {TideSpark} from './web/brief/TideSpark.tsx';
      export {regionInfo} from './web/app/App.tsx';
      export {render} from 'preact-render-to-string';
      export {h} from 'preact';`},
    bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact',
    plugins: rendererPlugins,
  });
  mod = await import(pathToFileURL(out).href);
  return mod;
}

test('TideSpark mounts the curve through CoastMarkup and lists the events with the reference level', async () => {
  const {TideSpark, render, h} = await load();
  const brief = buildCoastBrief({report, county: slo, areaId: 'central', profile: 'boat', date, now, at: '2026-10-08T21:00:00.000Z'});
  const html = render(h(TideSpark, {brief, now}));
  assert.match(html, /^<figure class="app-spark" aria-label="Tide curve"><div class="app-coast-markup" data-coast-theme="tokens" data-renderer="chart"><\/div><figcaption>/);
  assert.equal((html.match(/<li>/g) ?? []).length, brief.tideEvents.length);
  assert.ok(brief.tideEvents.length >= 2);
  assert.match(html, /<li>(High|Low) <span class="ui-mono">\d{1,2}:\d\d [ap]m · \d+\.\d ft MLLW<\/span><\/li>/);
});

const NO_CURVE_TEXT = 'No tide curve for this place. The times below are the day’s predicted highs and lows.';
const sparkBrief = overrides => buildCoastBrief({report: {...report, ...overrides}, county: slo, areaId: 'central', profile: 'boat', date, now, at: '2026-10-08T21:00:00.000Z'});

test('TideSpark: no curve but events says there is no curve for this place and keeps the events', async () => {
  const {TideSpark, render, h} = await load();
  const brief = sparkBrief({tides: []});
  assert.ok(brief.tideEvents.length >= 1);
  const html = render(h(TideSpark, {brief, now}));
  assert.equal(TIDE_NO_CURVE, NO_CURVE_TEXT);
  assert.ok(html.includes(`<span class="app-spark-empty">${NO_CURVE_TEXT}</span>`));
  assert.doesNotMatch(html, /Tide series unavailable/);
  assert.doesNotMatch(html, /app-coast-markup/);
  assert.match(html, /<figcaption><ul class="app-spark-events"><li>/);
  assert.equal((html.match(/<li>/g) ?? []).length, brief.tideEvents.length);
});

test('TideSpark: no curve and no events reads "Tide series unavailable" with no list', async () => {
  const {TideSpark, render, h} = await load();
  const brief = sparkBrief({tides: [], tideEvents: []});
  assert.equal(brief.tideEvents.length, 0);
  const html = render(h(TideSpark, {brief, now}));
  assert.match(html, /<span class="app-spark-empty">Tide series unavailable<\/span>/);
  assert.doesNotMatch(html, /figcaption|app-coast-markup/);
});

test('TideSpark: one curve point (fewer than two) with events reads the no-curve text', async () => {
  const {TideSpark, render, h} = await load();
  const brief = sparkBrief({tides: synthetic.slice(0, 1)});
  assert.equal(brief.tides.length, 1);
  assert.ok(brief.tideEvents.length >= 1);
  const html = render(h(TideSpark, {brief, now}));
  assert.ok(html.includes(`<span class="app-spark-empty">${NO_CURVE_TEXT}</span>`));
  assert.doesNotMatch(html, /app-coast-markup/);
  assert.match(html, /<figcaption>/);
});

test('TideSpark: before a brief it shows its empty state, byte-identical', async () => {
  const {TideSpark, render, h} = await load();
  assert.equal(render(h(TideSpark, {brief: null, now})), '<figure class="app-spark" aria-label="Tide curve"><span class="app-spark-empty">—</span></figure>');
});

test('the tide tile with no curve and no next event still reads "Tide series unavailable"', () => {
  const brief = sparkBrief({tides: [], tideEvents: []});
  assert.equal(brief.tiles.find(t => t.id === 'tide').detail, TIDE_UNAVAILABLE);
});
