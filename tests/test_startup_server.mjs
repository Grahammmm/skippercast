import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {withStartupServer} from '../scripts/measure_startup.mjs';

const fixture = fileURLToPath(new URL('./fixtures/startup-process.mjs', import.meta.url));
const posix = {skip: process.platform === 'win32'};
function fakeSite(t) {
  const directory = mkdtempSync(join(tmpdir(), 'measure-startup-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  mkdirSync(join(directory, 'e2e'));
  copyFileSync(fixture, join(directory, 'e2e/serve.mjs'));
  return directory;
}

async function marker(directory, name) {
  const file = join(directory, name);
  for (let attempt = 0; attempt < 150; attempt++) {
    if (existsSync(file) && readFileSync(file, 'utf8')) return readFileSync(file, 'utf8');
    await delay(10);
  }
  assert.fail(`Did not receive ${name}`);
}

for (const fails of [false, true]) {
  test(`a standalone startup measurement stops the local worker on ${fails ? 'error' : 'success'}`,
    posix, async t => {
      const directory = fakeSite(t);
      let worker;
      const result = withStartupServer({directory, port: '9876'}, async base => {
        assert.equal(base, 'http://localhost:9876');
        worker = await marker(directory, 'worker.started');
        if (fails) throw Error('browser launch failed');
        return 73;
      });
      if (fails) await assert.rejects(result, /browser launch failed/);
      else assert.equal(await result, 73);
      assert.equal(await marker(directory, 'worker.stopped'), worker);
    });
}

test('a failed launcher cannot leave the worker alive during the measurement', posix, async t => {
  const directory = fakeSite(t);
  writeFileSync(join(directory, 'exit-early'), '');
  await withStartupServer({directory, port: '9876'}, async () => {
    const started = await marker(directory, 'worker.started');
    assert.equal(await marker(directory, 'worker.stopped'), started);
  });
});

test('terminating a standalone measurement also terminates the worker it launched', posix, async t => {
  const directory = fakeSite(t);
  const client = spawn(process.execPath, [fixture, 'measure', directory], {stdio: 'ignore'});
  const finished = once(client, 'exit');
  t.after(() => { if (client.exitCode === null && !client.signalCode) client.kill('SIGTERM'); });
  const started = await marker(directory, 'worker.started');
  assert.ok(client.kill('SIGTERM'));
  assert.deepEqual(await finished, [143, null]);
  assert.equal(await marker(directory, 'worker.stopped'), started);
});

test('a local launch failure leaves no process handlers behind', async () => {
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP', 'exit'];
  const counts = () => signals.map(s => process.listenerCount(s));
  const before = counts();
  await assert.rejects(withStartupServer({directory: 'directory-that-does-not-exist', port: '9876'},
    () => assert.fail('measurement should not run')), {code: 'ENOENT'});
  assert.deepEqual(counts(), before);
});

test('a supplied startup server is borrowed and never launched or signalled', async () => {
  const base = 'http://localhost:9876';
  const options = {base, directory: 'directory-that-does-not-exist'};
  assert.equal(await withStartupServer(options, async url => url), base);
  await assert.rejects(withStartupServer(options, async () => { throw Error('measurement failed'); }), /measurement failed/);
});
