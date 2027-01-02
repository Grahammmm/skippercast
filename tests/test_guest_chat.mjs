// Chat travels with the site switched off: what it may add, what it must leave
// alone, and what answers before anyone turns it on.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import original from '../release/rebuild-a/server/edition.mjs';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestBoats} from '../scripts/guest-boats.mjs';
import {addGuestBrand} from '../scripts/guest-brand.mjs';
import {addGuestChat, reviewed} from '../scripts/guest-chat.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';

const {scope} = original, origin = 'https://skippercast.com', path = '/rebuild-a/chat/';
const kit = new URL('../release/', import.meta.url);

test('Chat adds its own folder, and stays shut until it is switched on', async t => {
  const dist = mkdtempSync(join(tmpdir(), 'guest-chat-'));
  t.after(() => rmSync(dist, {recursive: true, force: true}));
  const root = join(dist, 'client', scope), entry = join(dist, 'server/edition.mjs');
  cpSync(new URL('rebuild-a/server', kit), join(dist, 'server'), {recursive: true});
  cpSync(new URL('rebuild-a/client' + scope, kit), root, {recursive: true, filter: p => !/\.(webp|png)$/.test(p)});
  mkdirSync(join(dist, 'server'), {recursive: true});
  writeFileSync(join(dist, 'server/index.js'), "export default {fetch: async () => new Response('ordinary site'), scheduled: () => 'kept'};\nexport const named = 1;\n");
  for (const step of [addChartNames, addGuestEditions, addGuestBrand, addGuestBoats]) await step(dist);
  const edition = () => JSON.parse(readFileSync(entry, 'utf8').match(/^export default (.*);\n?$/)[1]);
  const before = edition();
  await addGuestChat(dist);
  const after = edition(), added = after.staticFiles.slice(before.staticFiles.length);

  await t.test('the ordinary guest is unchanged', () => {
    assert.deepEqual({...after, staticFiles: after.staticFiles.slice(0, before.staticFiles.length)}, before);
    assert.ok(added.length > 10, String(added));
    // Browsers keep these for a year, so each name holds the hash of its bytes.
    for (const name of added) {
      const hash = createHash('sha256').update(readFileSync(join(root, name))).digest('hex').slice(0, 16);
      assert.match(name, new RegExp('^chat/[a-z]+[.]' + hash + '[.](js|css)$'));
    }
    assert.doesNotMatch(before.html + before.sw, /chat\/[a-z]+\./);
  });

  const own = id => added.find(name => name.startsWith('chat/' + id + '.'));
  await t.test('every import exists in this guest, and is fetched before Chat starts', async () => {
    // esbuild refuses a missing file or a name the guest no longer exports.
    const {metafile} = await build({entryPoints: [join(root, own('site'))], bundle: true, write: false, format: 'esm',
      metafile: true, logLevel: 'silent', absWorkingDir: root});
    const list = JSON.parse(readFileSync(join(root, own('start')), 'utf8').match(/^const files=(\[.*\]);$/m)[1])
      .map(name => new URL(name, origin + '/chat/').pathname.slice(1));
    const loaded = [...after.html.matchAll(/"([^"]+\.js)"/g)].map(([, name]) => name.replace(scope, '')), needed = new Set(loaded);
    // Spanish loads on demand, as it does for the guest page.
    (function follow(name) {
      if (needed.has(name)) return;
      needed.add(name);
      for (const next of metafile.inputs[name].imports) if (next.kind === 'import-statement') follow(next.path);
    })(own('site'));
    assert.deepEqual([...needed].filter(name => !loaded.includes(name)).sort(), list.filter(name => name.endsWith('.js')).sort());
    for (const name of list) assert.ok(after.staticFiles.includes(name), name);
  });

  await t.test('with no settings, only the status address answers', async () => {
    const {default: worker, named} = await import(pathToFileURL(join(dist, 'server/chat.mjs')));
    assert.equal(named, 1);
    assert.equal(worker.scheduled(), 'kept');
    const ask = (url, init, env = {}) => worker.fetch(new Request(origin + url, init), env, {});
    const half = {CHAT_ENABLED: '1', CHAT_SIGNING_KEY: 'x'.repeat(40)};   // switched on, but without its storage
    for (const env of [{}, half]) {
      const status = await ask(path + 'status', {}, env);
      assert.deepEqual([status.status, await status.text(), status.headers.get('Set-Cookie'), status.headers.get('X-Chat-Start')], [200, '', null, null]);
      for (const op of ['rules', 'ask', 'submit', 'agree', 'owner', 'pause', 'resume', 'report'])
        assert.equal((await ask(path + op, {method: 'POST', headers: {Origin: origin}}, env)).status, 404, op);
      for (const op of ['device', 'review/', 'widget', 'anything']) assert.equal((await ask(path + op, {}, env)).status, 404, op);
    }
    assert.equal(await (await ask('/privacy')).text(), 'ordinary site');
    const page = await ask(scope, {headers: {'Sec-Fetch-Mode': 'navigate', Accept: 'text/html'}});
    assert.match(await page.text(), /data-guest-only/);
  });

  await t.test('only the candidate export is handed to withChat as its fourth argument', async () => {
    for (const exported of [true, false]) {
      const fixture = join(dist, exported ? 'with-engine' : 'without-engine');
      cpSync(join(dist, 'server'), fixture, {recursive: true});
      if (exported) writeFileSync(join(fixture, 'index.js'), 'export default {}; export const chatEngine = {hold: 50000};');
      writeFileSync(join(fixture, 'chat/worker/chat.mjs'), 'export const withChat = (...args) => args;');
      const {default: args, chatEngine} = await import(pathToFileURL(join(fixture, 'chat.mjs')));
      assert.equal(args.length, 4);
      assert.equal(args[1], fetch);
      assert.equal(args[2].scope, scope);
      assert.equal(args[3], chatEngine);
      assert.equal(chatEngine?.hold, exported ? 50000 : undefined);
    }
  });

  await t.test('a second pass, or an edited copy, stops the build', async () => {
    await assert.rejects(addGuestChat(dist), /EEXIST/);
    const copy = join(dist, 'copy/');
    cpSync(new URL('chat', kit), copy, {recursive: true});
    assert.ok(reviewed(pathToFileURL(copy)).size > 20);
    writeFileSync(join(copy, 'worker/chat-policy.mjs'), '// edited\n');
    assert.throws(() => reviewed(pathToFileURL(copy)), /chat-policy\.mjs differs from source\.json/);
  });
});
