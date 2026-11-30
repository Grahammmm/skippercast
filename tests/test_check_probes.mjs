// pnpm check:probes: which class probes a change runs, and when a probe counts as passed.
import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PROBES, changedFiles, selectProbes, judge, probeTestFile, runProbe} from '../scripts/check-probes.mjs';

const ids = changed => selectProbes(changed).map(p => p.id);

test('a change to a covered file runs its probes; an unrelated change runs none', () => {
  assert.deepEqual(ids(['scripts/relief/regional_binding_receipt.py']),
    ['binding-receipt-interrupted-write', 'binding-receipt-refusals']);
  assert.deepEqual(ids(['server/advisor/channels/web.ts']), ['advisor-preview-refusal-never-queued']);
  assert.deepEqual(ids(['dist/sw.js', 'README.md']), ['sw-catch-rows-never-served']);
  assert.deepEqual(ids(['README.md', 'scripts/relief/regional_binding_receipt.py.bak', 'server/advisor/channelsx.ts']), []);
  assert.equal(ids(['scripts/check-probes.mjs']).length, PROBES.length);
});

test('a change to only a probe test file runs that probe', () => {
  assert.deepEqual(ids(['tests/test_sw.mjs']), ['sw-catch-rows-never-served']);
  assert.deepEqual(ids(['tests/test_advisor_outbound.mjs']), ['advisor-preview-refusal-never-queued']);
  assert.deepEqual(ids(['tests/unit/test_regional_binding_receipt.py']),
    ['binding-receipt-interrupted-write', 'binding-receipt-refusals']);
  for (const p of PROBES) assert.ok(ids([probeTestFile(p)]).includes(p.id), `${p.id}: own test file does not trigger it`);
});

test('moving a probe test away (staged or committed) still runs that probe from real git paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'probes-git-'));
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {cwd: dir, encoding: 'utf8'});
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  };
  try {
    git('init', '-q', '-b', 'base');
    mkdirSync(join(dir, 'tests'));
    writeFileSync(join(dir, 'tests/test_sw.mjs'), `${'// catch probe body\n'.repeat(20)}`);
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('switch', '-q', '-c', 'work');
    git('mv', 'tests/test_sw.mjs', 'tests/test_sw_moved.mjs');
    const ids = () => selectProbes(changedFiles('base', dir)).map(p => p.id);
    assert.deepEqual(ids(), ['sw-catch-rows-never-served'], 'staged rename');
    git('commit', '-q', '-m', 'move');
    assert.deepEqual(ids(), ['sw-catch-rows-never-served'], 'committed rename');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a probe whose test file is missing fails', () => {
  const missing = {cls: 'STALE-READER', id: 'gone', what: 'x', paths: [], node: 'tests/no_such_probe_test.mjs', pattern: 'catch'};
  const r = runProbe(missing);
  assert.equal(r.ok, false, r.why);
});

test('a probe whose filter ran nothing, skipped or failed is not a pass', () => {
  assert.equal(judge('node', '# tests 0\n# pass 0\n# fail 0\n', 0).ok, false);
  assert.equal(judge('node', '# pass 1\n# fail 0\n# skipped 1\n', 0).ok, false);
  assert.equal(judge('node', '# pass 2\n# fail 1\n', 1).ok, false);
  assert.equal(judge('node', '# pass 3\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n', 0).ok, true);
  assert.equal(judge('py', '1 skipped in 0.01s', 0).ok, false);
  assert.equal(judge('py', 'no tests ran in 0.01s', 5).ok, false);
  assert.equal(judge('py', '1 failed, 1 passed in 0.2s', 1).ok, false);
  assert.equal(judge('py', '6 passed in 0.2s', 0).ok, true);
  assert.equal(judge('py', '6 passed in 0.2s', 1).ok, false);
});

test('every probe names files and a test that exist in the repo', () => {
  for (const p of PROBES) {
    for (const path of p.paths) assert.ok(existsSync(path), `${p.id}: ${path} is missing`);
    if (p.node) {
      assert.match(readFileSync(p.node, 'utf8'), new RegExp(`Test\\('[^']*${p.pattern}`, 'i'), `${p.id}: no test matches`);
    } else {
      const [file, name] = p.py.split('::');
      assert.match(readFileSync(file, 'utf8'), new RegExp(`def ${name}\\(`), `${p.id}: ${p.py} is missing`);
    }
  }
});
