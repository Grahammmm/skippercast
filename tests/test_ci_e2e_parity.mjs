// CI-PARITY-1: a pull request must run the same e2e projects as main.
// Since CI-2, main pushes ran E2E_WIDE=1 while pull requests did not, so main ran tests no pull
// request could run, and a fix pull request went green without running the test it fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const workflow = readFileSync(fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url)), 'utf8');

// The e2e job: from its key to the next job key (two-space indent), comment lines dropped.
const job = workflow.split(/^  e2e:\n/m)[1]?.split(/^  [a-z][\w-]*:\n/m)[0] ?? '';
const offenders = job.split('\n').filter(line => !/^\s*#/.test(line) && /\bE2E_\w+/.test(line) && /github\.event_name/.test(line));

test('the live weights name one positive share for each configured shard', () => {
  const total = Number(/--shard="\$SHARD\/(\d+)"/.exec(job)?.[1]);
  const weights = /^\s*PWTEST_SHARD_WEIGHTS:\s*'([\d:]+)'\s*$/m.exec(job)?.[1].split(':').map(Number);
  assert.ok(total > 0);
  assert.equal(weights?.length, total);
  assert.ok(weights.every(n => Number.isSafeInteger(n) && n > 0));
});

test('ci.yml e2e job never sets an E2E_* variable from github.event_name', () => {
  assert.ok(job.includes('E2E_WIDE'), 'the e2e job was not found in ci.yml (key renamed?)');
  assert.deepEqual(offenders, [],
    'A pull request and main must run the same e2e projects. Setting an E2E_* variable from github.event_name lets main run ' +
    'tests a pull request cannot run, so a fix pull request goes green without running the test it fixes. Set it for every event.');
});

// ci_select.py takes a missing EVENT for a pull request, and only a pull request may leave out the old app's specs.
test('ci.yml tells the path selector which event it runs for', () => {
  const changes = workflow.split(/^  changes:\n/m)[1]?.split(/^  [a-z][\w-]*:\n/m)[0] ?? '';
  assert.match(changes, /^ +EVENT: \$\{\{ github\.event_name \}\}$/m);
});

// The e2e step splits its shards by time with a variable Playwright reads but does not document. If an
// upgrade stops reading it, every shard quietly takes an equal share again and no other check notices.
test('the installed Playwright splits shards by the weights variable ci.yml sets', () => {
  const name = /^\s*(PWTEST_\w+):\s*['"]?\d+(?::\d+)*['"]?\s*$/m.exec(job)?.[1];
  assert.ok(name, 'the e2e job sets no shard weights (if that is intended, remove this test with the variable)');
  const dir = mkdtempSync(join(tmpdir(), 'sc-shard-weights-'));
  try {
    const out = join(dir, 'run.json');
    writeFileSync(join(dir, 'playwright.config.mjs'), `export default {testDir: ${JSON.stringify(dir)}, outputDir: ${JSON.stringify(join(dir, 'results'))}, fullyParallel: true, workers: 1, reporter: [['json', {outputFile: ${JSON.stringify(out)}}]]};`);
    writeFileSync(join(dir, 'four.spec.mjs'), `import {test} from ${JSON.stringify(resolve('node_modules/@playwright/test/index.mjs'))};
      for (const n of [1, 2, 3, 4]) test('t' + n, () => {});`);
    const firstOfTwo = weights => {
      const run = spawnSync('pnpm', ['exec', 'playwright', 'test', '--config', join(dir, 'playwright.config.mjs'), '--shard=1/2'],
        {encoding: 'utf8', timeout: 60_000, env: {...process.env, [name]: weights}});
      assert.equal(run.status, 0, run.stderr + run.stdout);
      return JSON.parse(readFileSync(out, 'utf8')).suites.flatMap(s => s.specs).map(s => s.title);
    };
    assert.deepEqual(firstOfTwo('3:1'), ['t1', 't2', 't3']);
    assert.deepEqual(firstOfTwo('1:3'), ['t1']);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
