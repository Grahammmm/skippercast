// Every fresh build of the site gets the guest kit attached. The kit names what it was made for, never the build itself:
// a stored build id or hash of sw.js changes with every client change and puts all open pull requests in conflict.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {attachGuest, inputs} from '../release/rebuild-a/attach-guest.mjs';

const kit = JSON.parse(await readFile(new URL('../release/rebuild-a/guest.json', import.meta.url), 'utf8'));
const sha = text => createHash('sha256').update(text).digest('hex');
const site = build => ({
  'client/sw.js': `const BUILD = '${build}';\nfunction routeFor(request, origin) {\n  if (request.mode === 'navigate') return 'shell';\n}\n`,
  'client/precache.json': JSON.stringify({build, assets: []}),
  'server/index.js': `// /landing.${build}.html`,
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
  const dist = join(root, 'dist'), source = join(root, 'kit'), now = site('0123456789'), later = site('abcdef0123');
  const modules = Object.fromEntries(Object.keys(kit.files).filter(name => name.startsWith('server/')).map(name => [name, '// ' + name]));
  const hashes = files => Object.fromEntries(Object.entries(files).map(([name, text]) => [name, sha(text)]));
  await put(source, {...modules, 'guest.json': JSON.stringify({scope: kit.scope, files: hashes(modules),
    base: hashes(Object.fromEntries(inputs.map(name => [name, now['client/' + name]])))})});
  await put(dist, now);
  for (const [name, text, reason] of [
    ['client/sw.js', later['client/sw.js'], /Check legacy service worker and build/],
    ['client/precache.json', later['client/precache.json'], /Check legacy service worker and build/],
    ['server/index.js', later['server/index.js'], /Worker and assets disagree/],
    ...inputs.map(name => ['client/' + name, 'changed', /Build input changed/])
  ]) {
    await put(dist, {[name]: text});
    await assert.rejects(attachGuest(dist, source), reason, name);
    await put(dist, {[name]: now[name]});
  }
  assert.ok(!existsSync(join(dist, 'client/rebuild-a')));
  await put(dist, later);
  await attachGuest(dist, source);
  assert.match(await readFile(join(dist, 'client/sw.js'), 'utf8'), /startsWith\('\/rebuild-a\/'\)\) return null/);
});

test('the stored kit names no build', () => {
  assert.ok(!('build' in kit), "Take main's release/rebuild-a/guest.json: it holds no build id any more");
  assert.deepEqual(Object.keys(kit.base), inputs, "Take main's release/rebuild-a/guest.json: sw.js and precache.json are not stored there any more");
});
