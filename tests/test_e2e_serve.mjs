import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import test from 'node:test';
import {browserWrangler} from '../e2e/wrangler-cli.mjs';

const root = resolve(import.meta.dirname, '..');
const tools = resolve(root, 'scripts/deploy-tools');
const version = JSON.parse(readFileSync(resolve(tools, 'package.json'))).dependencies.wrangler;
const pin = 'wrangler@' + version;

test('the local browser server keeps using the same npx pin for setup and the Worker', () => {
  assert.deepEqual(browserWrangler({pin, ci: undefined, run: assert.fail}), {
    cli: ['npx', '--yes', pin], worker: ['npx', '--yes', '--package', pin, '--', process.execPath],
  });
});

function fixture(t) {
  const state = mkdtempSync(resolve(tmpdir(), 'browser-server-'));
  t.after(() => rmSync(state, {recursive: true, force: true}));
  const dest = resolve(state, 'cli'), bin = resolve(dest, 'node_modules/.bin');
  const pkg = resolve(dest, 'node_modules/wrangler'), cli = resolve(pkg, 'bin/wrangler.js');
  function install(installed) {
    mkdirSync(bin, {recursive: true});
    mkdirSync(resolve(pkg, 'bin'), {recursive: true});
    writeFileSync(resolve(pkg, 'package.json'), JSON.stringify({name: 'wrangler', version: installed}));
    writeFileSync(cli, '');
    writeFileSync(resolve(bin, 'wrangler'), '');
  }
  return {opts: {root, state, pin, ci: 'true'}, dest, bin, cli, install};
}

test('CI installs one locked copy in fresh test state and shares it across setup and the Worker', t => {
  const {opts, dest, bin, cli, install} = fixture(t);
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    for (const file of ['package.json', 'package-lock.json'])
      assert.deepEqual(readFileSync(resolve(dest, file)), readFileSync(resolve(tools, file)));
    install(version);
  };
  const commands = browserWrangler({...opts, run});
  assert.deepEqual(calls, [['npm', 'ci', '--prefix', dest, '--ignore-scripts', '--no-audit', '--no-fund']]);
  assert.deepEqual(commands, {cli: [process.execPath, cli], worker: [process.execPath], bin});
});

test('an absent or stale CI install cannot fall back to a different Worker on PATH', t => {
  const {opts, install} = fixture(t);
  assert.throws(() => browserWrangler({...opts, run() {}}), {code: 'ENOENT'});
  assert.throws(() => browserWrangler({...opts, run: () => install('0.0.0')}), /mismatched browser-test CLI/);
});
