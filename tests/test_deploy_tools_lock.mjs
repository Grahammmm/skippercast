// The locked deploy CLI (scripts/deploy-tools) runs in the Cloudflare deploy and
// rules-import jobs, next to the API token. Floors are the first fixed releases of
// the OSV advisories that matched the wrangler 4.142.0 tree: undici
// (GHSA-2m5v-pch6-74hx and 17 more), ws (GHSA-37g9-w4hg-h9qr), sharp (GHSA-wq5f-xc86-pv6w).
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {deployConfig} from '../scripts/wrangler_config.mjs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const lock = JSON.parse(read('scripts/deploy-tools/package-lock.json'));
const manifest = JSON.parse(read('scripts/deploy-tools/package.json'));

const FLOORS = {
  undici: {7: '7.30.1', 8: '8.12.2'},
  ws: {8: '8.23.0'},
  sharp: {0: '0.35.5'},
};

const parts = version => version.split('-')[0].split('.').map(Number);
const atLeast = (version, floor) => {
  const [a, b] = [parts(version), parts(floor)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

for (const [name, byMajor] of Object.entries(FLOORS)) {
  test(`every locked ${name} in the deploy CLI is at or above its advisory fix`, () => {
    const found = Object.entries(lock.packages)
      .filter(([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`));
    assert.ok(found.length > 0, `${name} is expected in the deploy CLI tree`);
    for (const [path, meta] of found) {
      const floor = byMajor[parts(meta.version)[0]];
      assert.ok(floor, `${path} ${meta.version} is on a major line with no reviewed floor`);
      assert.ok(atLeast(meta.version, floor), `${path} ${meta.version} is below ${floor}`);
    }
  });
}

test('the deploy CLI manifest, lock and browser-test Worker name one exact wrangler', () => {
  const version = manifest.dependencies.wrangler;
  assert.match(version, /^\d+\.\d+\.\d+$/, 'exact version, no range');
  assert.equal(lock.packages[''].dependencies.wrangler, version);
  assert.equal(lock.packages['node_modules/wrangler'].version, version);
  assert.match(read('e2e/serve.mjs'), new RegExp(`'wrangler@${version.replaceAll('.', '\\.')}'`));
  assert.match(read('e2e/worker.mjs'), new RegExp(`^const PIN = '${version.replaceAll('.', '\\.')}';`, 'm'));
});

test('deploy configs keep source map upload off while Workers Logs is on', () => {
  // wrangler 4.173 defaults upload_source_maps to observability.enabled; 4.142 left it off.
  const text = read('wrangler.jsonc');
  const id = '00000000-0000-0000-0000-000000000000';
  for (const options of [{}, {queues: true, analytics: true, advisor: true}, {invocationLogs: false}]) {
    const config = deployConfig(text, id, 'skippercast-feeds', '', options);
    assert.equal(config.observability.enabled, true);
    assert.equal(config.upload_source_maps, false, JSON.stringify(options));
  }
});
