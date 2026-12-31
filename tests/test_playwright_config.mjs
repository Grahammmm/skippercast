// SC1938-11: a local e2e run reuses a running server only when E2E_REUSE is exactly '1'; CI never does.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

let n = 0;
async function load(env) {
  const keys = ['CI', 'E2E_REUSE', 'E2E_PORT', 'E2E_OLD_APP'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, env);
  try {
    return (await import(`../playwright.config.ts?case=${n++}`)).default;
  } finally {
    for (const k of keys) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  }
}

test('reuseExistingServer is true only for a local run with E2E_REUSE=1', async () => {
  const cases = [[{CI: '1'}, false], [{}, false], [{E2E_REUSE: '1'}, true], [{CI: '1', E2E_REUSE: '1'}, false],
    [{E2E_REUSE: 'true'}, false], [{E2E_REUSE: 'yes'}, false], [{E2E_REUSE: '0'}, false], [{E2E_REUSE: ''}, false]];
  for (const [env, want] of cases) assert.equal((await load(env)).webServer.reuseExistingServer, want, JSON.stringify(env));
});

test('port and projects stay unchanged; ordinary tests never retry', async () => {
  const c = await load({E2E_PORT: '9000'});
  assert.equal(c.use.baseURL, 'http://localhost:9000');
  assert.equal(c.webServer.url, 'http://localhost:9000/api/health');
  assert.deepEqual(c.projects.map(p => p.name), ['phone', 'laptop']);
  assert.equal(c.retries, 0);
  assert.equal((await load({CI: '1'})).retries, 0);
  assert.equal((await load({})).use.baseURL, 'http://localhost:8787');
});

test('built output is imported as built, never through the test transform', async () => {
  assert.deepEqual((await load({CI: '1'})).build, {external: ['**/dist/**']});
});

test('only E2E_OLD_APP=false leaves out specs, and only the listed ones', async () => {
  const listed = JSON.parse(readFileSync(new URL('../e2e/old-app.json', import.meta.url), 'utf8'));
  assert.deepEqual((await load({E2E_OLD_APP: 'false'})).testIgnore, listed.map(name => `**/e2e/${name}`));
  for (const value of ['true', '', undefined]) assert.deepEqual((await load(value === undefined ? {} : {E2E_OLD_APP: value})).testIgnore, []);
  assert.deepEqual(listed, [...new Set(listed)].sort());
  for (const name of listed) {
    const spec = readFileSync(new URL(`../e2e/${name}`, import.meta.url), 'utf8');
    assert.doesNotMatch(spec, /guest-edition|edition\.mjs|rebuild-a/, `${name} opens the new app, so it must run on a change to it`);
  }
});
