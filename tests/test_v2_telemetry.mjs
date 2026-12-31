// The v2 pages start the cookie-less telemetry (web/telemetry.ts;
// docs/engineering/telemetry.md) that v1's dist/boot.js started until FE-61, and the funnel events
// they can send are exactly the ones the telemetry doc and the CHANGELOG name (the privacy notice
// says usage statistics are off, dist/privacy.html#analytics, so it names none).
// The event set is found by following every relative static and dynamic
// import from each v2 entry (web/ and the v1 modules in dist/ it loads) to
// the track('<event>') calls in the files reached.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync, statSync} from 'node:fs';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {precacheManifest, reachable} from '../scripts/precache.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = path => readFileSync(resolve(ROOT, path), 'utf8');
const IMPORT = /^import \{initTelemetry\} from '(?:\.\.\/)+web\/telemetry\.ts';$|^import \{initTelemetry\} from '\.\.\/telemetry\.ts';$/m;
const CALL = /^initTelemetry\(\);$/gm;

/** The v2 events, by entry: what the notice and docs must list. */
const V2_EVENTS = {
  'web/landing/main.tsx': [],
  'web/app/main.tsx': ['offline_saved', 'port_selected', 'spot_saved'],
};

const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]+)\2/g;
function resolveImport(from, spec) {
  const base = resolve(dirname(from), spec.replace(/\?app$/, ''));
  for (const file of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`]) if (existsSync(file) && statSync(file).isFile()) return file;
  return null;
}
/** Every file reachable from `entry` and the funnel events their track() calls name. */
function reach(entry, {staticOnly = false} = {}) {
  const seen = new Set(), stack = [resolve(ROOT, entry)], events = new Set(), dynamic = [];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const code = readFileSync(file, 'utf8');
    for (const match of code.replace(/^import type .*$/gm, '').matchAll(SPECIFIER)) {
      if (staticOnly && match[1].includes('(')) continue;
      const next = resolveImport(file, match[3]);
      if (next) stack.push(next);
    }
    if (['web/telemetry.ts', 'web/optional-telemetry.ts'].includes(relative(ROOT, file))) continue;
    for (const match of code.matchAll(/\btrack\(\s*([^,)]*)/g)) {
      const literal = /^(['"])([a-z_]+)\1$/.exec(match[1].trim());
      if (literal) events.add(literal[2]); else dynamic.push(`${relative(ROOT, file)}: track(${match[1]}`);
    }
  }
  return {seen, events: [...events].sort(), dynamic};
}

for (const entry of Object.keys(V2_EVENTS)) {
  test(`${entry} starts telemetry once, before it renders`, () => {
    const code = source(entry);
    const app = entry === 'web/app/main.tsx';
    if (app) {
      assert.match(code, /^import \{startOptionalTelemetry\} from '\.\.\/optional-telemetry\.ts';$/m);
      assert.match(source('web/optional-telemetry.ts'), /import\('\.\/telemetry\.ts\?app'\)/);
      assert.equal([...source('web/optional-telemetry.ts').matchAll(/\binitTelemetry\(\{views: true\}\)/g)].length, 1);
    } else assert.match(code, IMPORT, 'imports initTelemetry from web/telemetry.ts');
    const calls = [...code.matchAll(app ? /^const telemetryReady = startOptionalTelemetry\(\);$/gm : CALL)];
    assert.equal(calls.length, 1, 'one top-level initTelemetry() call');
    // Before the first render, so an error while the page builds is reported too.
    const render = code.search(/^(?:  )?(?:mount\(|if \(host\) \{ host\.replaceChildren\(\); render\(<App)/m);   // SC1407-09: inside the async start() once the language is ready
    assert.ok(render > 0, 'finds the first render');
    assert.ok(calls[0].index < render, 'initTelemetry() runs before the first render');
    if (app) assert.match(code.slice(calls[0].index, render), /await Promise\.all\(\[languageReady, telemetryReady\]\);/);
  });

  test(`${entry} can send exactly the funnel events the notice lists for it`, () => {
    const {seen, events, dynamic} = reach(entry);
    assert.ok(seen.size > 20, `follows the import graph (${seen.size} files)`);
    assert.deepEqual(dynamic, [], 'every track() call in reach names its event literally');
    assert.deepEqual(events, V2_EVENTS[entry]);
  });
}

test('AGE-11016: no static app import, including through planner or home-port, requires telemetry', () => {
  const app = 'web/app/main.tsx', telemetry = resolve(ROOT, 'web/telemetry.ts');
  const {seen} = reach(app);
  for (const entry of [app, 'web/planner.ts', 'dist/home-port.js', 'dist/offline-pack.js', 'web/app/CommandBar.tsx']) {
    assert.ok(seen.has(resolve(ROOT, entry)), entry);
    const graph = reach(entry, {staticOnly: true}).seen;
    assert.ok(graph.has(resolve(ROOT, 'web/optional-telemetry.ts')), entry);
    assert.ok(!graph.has(telemetry), entry);
  }
  assert.ok(seen.has(telemetry));
  assert.ok(reach('web/landing/main.tsx', {staticOnly: true}).seen.has(telemetry));
});

test('AGE-11016: omits only the map telemetry instance from the required offline pack', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'offline-telemetry-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const optional = '../web/telemetry.ts?app', shared = '_telemetry.js';
  const manifest = {
    'app.html': {file: 'assets/app.1111111111.js', imports: ['chart'], dynamicImports: [optional]},
    '../web/app/early.ts': {file: 'assets/early.2222222222.js'},
    'landing.html': {file: 'assets/landing.3333333333.js', imports: [shared]},
    'advisor.html': {file: 'assets/advisor.4444444444.js', imports: [shared], isEntry: true},
    [optional]: {file: 'assets/telemetry.5555555555.js', imports: ['chart']},
    [shared]: {file: 'assets/telemetry.6666666666.js'},
    chart: {file: 'assets/chart.7777777777.js'},
  };
  await mkdir(join(dir, '.vite'));
  await mkdir(join(dir, 'assets'));
  await writeFile(join(dir, '.vite/manifest.json'), JSON.stringify(manifest));
  for (const {file} of Object.values(manifest)) await writeFile(join(dir, file), '');
  const cache = await precacheManifest(dir, 'fixture');
  const online = [...reachable(manifest, ['app.html', '../web/app/early.ts'])].sort();
  assert.deepEqual(online.filter(file => !cache.v2.assets.includes(file)), [`/${manifest[optional].file}`]);
  assert.ok(cache.v2.assets.includes(`/${manifest.chart.file}`));
  assert.ok(cache.assets.includes(`/${manifest[shared].file}`));
  assert.ok(!cache.assets.includes(`/${manifest[optional].file}`));
});

test('the telemetry doc and CHANGELOG name every v2 event; the notice says usage statistics are off', () => {
  const all = [...new Set(Object.values(V2_EVENTS).flat())];
  const notice = source('dist/privacy.html'), doc = source('docs/engineering/telemetry.md');
  const v2Doc = /The v2 pages[^\n]+/.exec(doc)?.[0] ?? '';
  const changelog = source('CHANGELOG.md').split(/^## /m)[1].split('\n').find(line => line.includes('anonymous usage statistics')) ?? '';
  for (const event of all) {
    assert.match(v2Doc, new RegExp(`\`${event}\``), `doc: ${event}`);
    assert.match(changelog, new RegExp(`\`${event}\``), `CHANGELOG: ${event}`);
  }
  // ITEM-07 decision 2 (OFF): the notice carries the approved one-line replacement and no event names.
  assert.match(notice, /We do not collect usage statistics\./);
  for (const event of all) assert.doesNotMatch(notice, new RegExp(`<code>${event}</code>`), `notice names no event while analytics is off: ${event}`);
});
