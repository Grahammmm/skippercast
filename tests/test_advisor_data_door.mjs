// The Fishing Friend's one data door (spec 012 FR-004/SC-003; docs/advisor-data-api.md).
// Contracts: (1) the Friend's brain (server/advisor/answers, score, tools, vision, intake and
// links.ts) imports no JSON and no server/feeds.ts, and never touches the REGIONS global; only
// server/advisor/data/ does. (2) The doc's endpoint tables equal the door's exports, and each
// catalog row names the file the door really imports. (3) A direct D1 or fetch read in the brain
// sits only in a file the doc lists ("Not yet through the door" or "Outside the data API"), and a
// listed file still has one, so the list shrinks as reads move behind the door. (4) The doc's
// tools table names every registered tool exactly once, as data or action.
// Bugs caught: a tool importing a catalog or feed past the door (an answer whose source the doc
// cannot trace, and that a future MCP would not expose), a door endpoint missing from the doc, a
// new direct database read slipping in unlisted, or a new tool nobody classified. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync, readdirSync, statSync, existsSync} from 'node:fs';
import {dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ADV = join(ROOT, 'server/advisor');
const DOC = readFileSync(join(ROOT, 'docs/advisor-data-api.md'), 'utf8');
const rel = p => relative(ROOT, p).split('\\').join('/');

const walk = dir => readdirSync(dir).flatMap(name => {
  const p = join(dir, name);
  return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
});
const BRAIN = [...['answers', 'score', 'tools', 'vision', 'intake'].flatMap(d => walk(join(ADV, d))), join(ADV, 'links.ts')];
const code = p => readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const specifiers = text => [...text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s*'([^']+)'|\bimport\(\s*'([^']+)'\s*\)/g)].map(m => m[1] ?? m[2]);

/** The doc section under a heading, up to the next heading of the same or higher level. */
function section(heading) {
  const start = DOC.indexOf(`\n${heading}\n`);
  assert.ok(start >= 0, `doc has ${heading}`);
  const level = heading.match(/^#+/)[0].length;
  const rest = DOC.slice(start + heading.length + 2);
  const end = rest.search(new RegExp(`\\n#{1,${level}} `));
  return end < 0 ? rest : rest.slice(0, end);
}
/** A section's one table, without its header and separator rows. */
const rows = text => text.split('\n').filter(l => l.startsWith('|')).slice(2).map(l => l.split('|').slice(1, -1).map(c => c.trim()));
const ticked = cell => [...cell.matchAll(/`([^`]+)`/g)].map(m => m[1]);

test('the brain reads catalogs, feeds and region manifests only through server/advisor/data/', () => {
  const feeds = join(ROOT, 'server/feeds.ts'), catalog = join(ROOT, 'catalog');
  assert.ok(BRAIN.length > 40, 'the brain scan found the advisor files');
  for (const file of BRAIN) {
    const text = code(file);
    for (const spec of specifiers(text)) {
      if (!spec.startsWith('.')) continue;
      const target = resolve(dirname(file), spec);
      assert.ok(!spec.endsWith('.json'), `${rel(file)} imports ${spec}; read it through server/advisor/data/`);
      assert.notEqual(target, feeds, `${rel(file)} imports server/feeds.ts; use data/feeds.ts`);
      assert.ok(!target.startsWith(catalog + '/'), `${rel(file)} imports ${spec}; use data/catalog.ts`);
    }
    assert.doesNotMatch(text, /\bREGIONS\b/, `${rel(file)} reads the REGIONS global; use data/regions.ts`);
  }
});

const DOORS = {
  '### Marine alerts (`server/advisor/data/alerts.ts`)': 'server/advisor/data/alerts.ts',
  '### Catalogs (`server/advisor/data/catalog.ts`)': 'server/advisor/data/catalog.ts',
  '### Access (`server/advisor/data/access.ts`)': 'server/advisor/data/access.ts',
  '### Feeds (`server/advisor/data/feeds.ts`)': 'server/advisor/data/feeds.ts',
  '### Regions (`server/advisor/data/regions.ts`)': 'server/advisor/data/regions.ts',
  '### Records (`server/advisor/data/records.ts`)': 'server/advisor/data/records.ts',
};

test('the doc endpoint tables equal the door exports, and catalog rows name the imported file', async () => {
  assert.deepEqual(readdirSync(join(ADV, 'data')).sort(), Object.values(DOORS).map(p => p.split('/').pop()).sort(), 'every door file has a doc section');
  for (const [heading, path] of Object.entries(DOORS)) {
    const exported = Object.keys(await import(join(ROOT, path))).sort();
    const documented = rows(section(heading)).map(r => ticked(r[0])[0]).sort();
    assert.deepEqual(documented, exported, `${heading} lists exactly the exports of ${path}`);
  }
  const source = readFileSync(join(ADV, 'data/catalog.ts'), 'utf8');
  const imported = Object.fromEntries([...source.matchAll(/^import (\w+) from '\.\.\/\.\.\/\.\.\/(catalog\/[\w/-]+\.json)'/gm)].map(m => [m[1], m[2]]));
  for (const [name, file] of rows(section('### Catalogs (`server/advisor/data/catalog.ts`)'))) {
    assert.equal(ticked(file)[0], imported[ticked(name)[0]], `${name} names the file data/catalog.ts imports`);
    assert.ok(existsSync(join(ROOT, ticked(file)[0])));
  }
});

test('direct D1 and fetch reads sit only in listed files, and every listed file still has one', () => {
  const direct = BRAIN.filter(f => /\.(?:prepare|batch)\(|(?:^|[^\w$])fetch\(/m.test(code(f))).map(rel).sort();
  // Every SkipperCast read is behind the door now, so "Not yet through the door" lists none; a new one must be listed there.
  const pending = rows(section('## Not yet through the door')).flatMap(r => ticked(r[1]));
  const outside = ticked(section('## Outside the data API')).filter(s => s.startsWith('server/'));
  const listed = [...new Set([...pending, ...outside])].sort();
  assert.ok(outside.length, 'the outside list parsed');
  assert.deepEqual(direct, listed, 'the doc lists exactly the brain files with direct reads');
});

test('the tools table names every registered tool once, as data or action', async () => {
  globalThis.REGIONS ??= {};
  globalThis.DEPLOYMENT ??= JSON.parse(readFileSync(join(ROOT, 'deployments/production.json'), 'utf8'));
  const {TOOLS} = await import('../server/advisor/tools/index.ts');
  const table = rows(section('## Tools'));
  const names = table.map(r => ticked(r[0])[0]);
  assert.equal(new Set(names).size, names.length, 'no tool listed twice');
  assert.deepEqual([...names].sort(), TOOLS.map(t => t.name).sort());
  for (const [name, kind] of table) assert.ok(kind === 'data' || kind === 'action', `${name} kind is data or action, got ${kind}`);
  // A data tool's endpoints are real door endpoints.
  const endpoints = new Set(Object.keys(DOORS).flatMap(h => rows(section(h)).map(r => ticked(r[0])[0])));
  for (const [name, , reads] of table) for (const e of ticked(reads)) assert.ok(endpoints.has(e), `${name} reads ${e}, which is not a door endpoint`);
});
