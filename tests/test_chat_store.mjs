// Chat's storage Worker: what may be released, and when the deploy leaves it alone.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const read = name => readFileSync(join(repo, 'release/chat', name), 'utf8');
const source = JSON.parse(read('source.json'));
const digest = createHash('sha256').update(JSON.stringify(source.files)).digest('hex');

// Stands in for the locked CLI: keeps Cloudflare's state in one file and logs each call.
const fakeWrangler = `#!/usr/bin/env node
const {readFileSync, writeFileSync} = require('node:fs');
const args = process.argv.slice(2), path = process.env.FAKE_STATE;
const state = JSON.parse(readFileSync(path, 'utf8'));
state.calls.push(args);
const save = () => writeFileSync(path, JSON.stringify(state));
const command = args.slice(0, 2).join(' ');
if (args[0] === 'deploy') {
  if (state.refuse) { save(); console.error('secret-detail [code: 10064]'); process.exit(1); }
  if (!state.lost) state.live = {id: 'new', message: args[args.indexOf('--message') + 1]};
} else if (state.fail) { save(); console.error('secret-detail [code: ' + state.fail + ']'); process.exit(1); }
else if (!state.live) { save(); console.error('This Worker does not exist on your account. [code: 10007]'); process.exit(1); }
else if (state.garbled === args[0]) console.log('secret-detail, not JSON');
else if (command === 'deployments list') console.log(JSON.stringify(state.split ? [
  {created_on: '2026-12-02T00:00:00Z', versions: [{version_id: 'old', percentage: 50}, {version_id: state.live.id, percentage: 50}]}] : [
  {created_on: '2026-12-01T00:00:00Z', versions: [{version_id: 'old', percentage: 100}]},
  {created_on: '2026-12-02T00:00:00Z', versions: [{version_id: state.live.id, percentage: 100}]}]));
else if (command === 'versions list') console.log(JSON.stringify([
  {id: 'old', annotations: {'workers/message': 'chat-store ${'0'.repeat(64)} run 1'}},
  ...state.unlisted ? [] : [{id: state.live.id, annotations: {'workers/message': state.live.message}}]]));
save();
`;

function release(state = {}, {env = {}, edit} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'chat-store-'));
  try {
    mkdirSync(join(dir, 'scripts'));
    for (const name of ['chat_store_deploy.mjs', 'worker_versions.mjs']) cpSync(join(repo, 'scripts', name), join(dir, 'scripts', name));
    cpSync(join(repo, 'release/chat'), join(dir, 'release/chat'), {recursive: true});
    edit?.(join(dir, 'release/chat'));
    writeFileSync(join(dir, 'wrangler.cjs'), fakeWrangler, {mode: 0o700});
    writeFileSync(join(dir, 'state.json'), JSON.stringify({calls: [], ...state}));
    const run = spawnSync(process.execPath, [join(dir, 'scripts/chat_store_deploy.mjs')], {encoding: 'utf8', env: {
      PATH: process.env.PATH, WRANGLER: join(dir, 'wrangler.cjs'), FAKE_STATE: join(dir, 'state.json'),
      CLOUDFLARE_API_TOKEN: 'test', CLOUDFLARE_ACCOUNT_ID: 'test', GITHUB_RUN_ID: '7', ...env}});
    const {calls} = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    return {status: run.status, out: run.stdout + run.stderr, calls, deploys: calls.filter(([name]) => name === 'deploy')};
  } finally {
    rmSync(dir, {recursive: true});
  }
}

test('the storage Worker is private, and its files are the reviewed ones', async () => {
  const config = JSON.parse(read('store.json'));
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  for (const name of ['route', 'routes', 'vars', 'assets', 'triggers']) assert.ok(!(name in config), name);
  assert.match(source.commit, /^[0-9a-f]{40}$/);
  // `files` is the storage Worker. `site` is Chat's part of the site; a change there must not restart the storage.
  const listed = {...source.files, ...source.site};
  assert.equal(Object.keys(listed).length, Object.keys(source.files).length + Object.keys(source.site).length);
  const shipped = readdirSync(join(repo, 'release/chat'), {recursive: true, withFileTypes: true}).filter(f => f.isFile() && f.name !== 'source.json')
    .map(f => relative(join(repo, 'release/chat'), join(f.parentPath, f.name)));
  assert.deepEqual(Object.keys(listed).sort(), shipped.sort());
  for (const [name, expected] of Object.entries(listed)) assert.equal(createHash('sha256').update(read(name)).digest('hex'), expected, name);
  const needed = new Set();
  (function follow(name) {
    if (needed.has(name)) return;
    needed.add(name);
    for (const [, ref] of read(name).matchAll(/from ['"]\.\/([^'"]+)['"]/g)) follow('worker/' + ref);
  })(JSON.parse(read('store.json')).main);
  assert.deepEqual([...needed, 'store.json'].sort(), Object.keys(source.files).sort());
  const {default: handler, ...classes} = await import('../release/chat/' + config.main);
  assert.deepEqual(Object.keys(classes).sort(), [...config.migrations[0].new_sqlite_classes].sort());
  assert.equal((await handler.fetch()).status, 404);
});

test('a first release and a changed copy are deployed, then read back', () => {
  for (const state of [{}, {live: {id: 'a', message: 'chat-store ' + '1'.repeat(64) + ' run 3'}}, {live: {id: 'a', message: 'by hand'}}]) {
    const {status, out, deploys, calls} = release(state);
    assert.equal(status, 0, out);
    assert.deepEqual(deploys.map(args => args[2]), [`chat-store ${digest} run 7`]);
    assert.equal(calls.at(-1)[0], 'versions');
    assert.ok(calls.every(args => args.at(-2) === '--config' && args.at(-1).endsWith('/release/chat/store.json')));
  }
});

test('an unchanged copy is left running', () => {
  const {status, out, deploys} = release({live: {id: 'a', message: `chat-store ${digest} run 3`}});
  assert.equal(status, 0, out);
  assert.equal(deploys.length, 0);
});

test('nothing is deployed when the live version is unknown or a file was edited', () => {
  const known = {live: {id: 'a', message: 'by hand'}}, unknown = /Cannot tell which Chat storage version is live/;
  for (const [state, options, reason] of [
    [{fail: 10000}, {}, /deployments list failed \(Cloudflare code 10000\)/],
    [{...known, garbled: 'deployments'}, {}, /deployments list did not answer with JSON/],
    [{...known, garbled: 'versions'}, {}, /versions list did not answer with JSON/],
    [{...known, unlisted: true}, {}, unknown],
    [{...known, split: true}, {}, unknown],
    [{}, {edit: dir => writeFileSync(join(dir, 'worker/chat-room.mjs'), '// edited\n')}, /chat-room\.mjs differs/],
    [{}, {edit: dir => writeFileSync(join(dir, 'store.json'), '{"workers_dev":true}')}, /store\.json differs/],
  ]) {
    const {status, out, deploys} = release(state, options);
    assert.equal(status, 1);
    assert.match(out, reason);
    assert.doesNotMatch(out, /secret-detail/);
    assert.equal(deploys.length, 0);
  }
});

test('while Chat is off, its storage cannot hold up the site release', () => {
  const workflow = readFileSync(join(repo, '.github/workflows/deploy-cloudflare.yml'), 'utf8');
  const step = workflow.split("- name: Release Chat's storage Worker\n")[1].split('\n      - name: ')[0];
  assert.match(step, /^ {8}timeout-minutes: 3$/m);
  assert.match(step, /^ {8}continue-on-error: \$\{\{ vars\.CHAT_ENABLED != '1' \}\}$/m);
});

test('a refused or unconfirmed release fails, and no credentials means no calls', () => {
  assert.match(release({refuse: true}).out, /wrangler deploy failed \(Cloudflare code 10064\)/);
  const lost = release({lost: true, live: {id: 'a', message: 'by hand'}});
  assert.equal(lost.status, 1);
  assert.match(lost.out, /does not report the new Chat storage version live/);
  for (const name of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) {
    const {status, calls} = release({}, {env: {[name]: ''}});
    assert.equal(status, 0);
    assert.deepEqual(calls, []);
  }
});
