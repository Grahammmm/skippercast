// Every fresh build of the site gets the guest kit attached. The kit names what it was made for, never the build itself:
// a stored build id or hash of sw.js changes with every client change and puts all open pull requests in conflict.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {attachGuest, inputs, sha256} from '../release/rebuild-a/attach-guest.mjs';

const kit = JSON.parse(await readFile(new URL('../release/rebuild-a/guest.json', import.meta.url), 'utf8'));
const hashes = files => Object.fromEntries(Object.entries(files).map(([name, text]) => [name, sha256(text)]));
const site = (build, code = '') => ({
  'client/sw.js': `const BUILD = '${build}';${code}\nfunction routeFor(request, origin) {\n  if (request.mode === 'navigate') return 'shell';\n}\n`,
  'client/precache.json': JSON.stringify({build, static: [code]}),
  'server/index.js': `// /landing.${build}.html${code}`,
  ...Object.fromEntries(inputs.map(name => ['client/' + name, name]))
});
async function put(folder, files) {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(folder, name)), {recursive: true});
    await writeFile(join(folder, name), text);
  }
}

test('a new build needs no new kit, and a mixed one is refused before anything is written', async t => {
  const root = await mkdtemp(join(tmpdir(), 'attach-guest-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  // The build id covers the pages and the names of the scripts and styles, so `twin` has the same one with other code.
  const dist = join(root, 'dist'), source = join(root, 'kit'), now = site('0123456789'), twin = site('0123456789', '// other'), later = site('abcdef0123');
  const modules = Object.fromEntries(Object.keys(kit.files).filter(name => name.startsWith('server/')).map(name => [name, '// ' + name]));
  const base = hashes(Object.fromEntries(inputs.map(name => [name, now['client/' + name]])));
  await put(source, {...modules, 'guest.json': JSON.stringify({scope: kit.scope, files: hashes(modules), base})});
  await put(dist, now);
  const mixed = [twin, later].flatMap(other => Object.entries(other).filter(([name, text]) => text !== now[name]));
  assert.equal(mixed.length, 6, 'service worker, file list and Worker of both other builds');
  for (const [name, text] of [...mixed, ...inputs.map(name => ['client/' + name, 'changed'])]) {
    await put(dist, {[name]: text});
    await assert.rejects(attachGuest(dist, hashes(now), source), {message: 'Build input changed ' + join(dist, name)});
    await put(dist, {[name]: now[name]});
  }
  await assert.rejects(attachGuest(dist, {}, source), /Build input changed/, 'a build that does not say what it wrote');
  assert.ok(!existsSync(join(dist, 'client/rebuild-a')));
  await put(dist, later);
  await attachGuest(dist, hashes(later), source);
  assert.match(await readFile(join(dist, 'client/sw.js'), 'utf8'), /startsWith\('\/rebuild-a\/'\)\) return null/);
});

test('the kit stores nothing that a change of the site changes', () => {
  const remedy = 'Take guest.json from main. A change of the site needs no edit there.';
  assert.deepEqual(Object.keys(kit).sort(), ['base', 'files', 'scope'], remedy);
  assert.deepEqual(Object.keys(kit.base).sort(), [...inputs].sort(), remedy);
});

test('a second build in the same folder stops before it writes anything', {timeout: 60000}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'two-builds-')), lock = join(root, 'dist.lock'), region = join(root, 'regions/slow/region.json');
  const script = fileURLToPath(new URL('../scripts/build-worker.mjs', import.meta.url));
  const tick = () => wait(20, null, {signal: t.signal});   // ends with the test
  const runs = [], build = () => {
    const child = spawn(process.execPath, [script], {cwd: root}), run = {child, text: '', ended: once(child, 'close')};
    child.stderr.on('data', chunk => { run.text += chunk; });
    runs.push(run);
    return run;
  };
  // The first build stays in the middle of its work: this region is a pipe that nobody writes to.
  await mkdir(dirname(region), {recursive: true});
  assert.equal(spawnSync('mkfifo', [region]).status, 0);
  t.after(async () => {
    for (const {child, ended} of runs) { child.kill('SIGKILL'); await ended; }
    await rm(root, {recursive: true, force: true});
  });
  const first = build();
  while (!existsSync(lock)) { assert.equal(first.child.exitCode, null, first.text); await tick(); }
  const second = build();
  assert.equal((await second.ended)[0], 1);
  assert.match(second.text, /Another build is writing dist/);
  assert.deepEqual((await readdir(root)).sort(), ['dist.lock', 'regions'], 'nothing written, and the first build keeps its lock');
  // Stopped, a build leaves the folder free. So does one that fails.
  first.child.kill('SIGTERM');
  while (existsSync(lock)) await tick();
  await rm(region);
  const third = build();
  assert.equal((await third.ended)[0], 1);
  assert.match(third.text, /ENOENT.*production\.json/);
  assert.ok(!existsSync(lock));
});
