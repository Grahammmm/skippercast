// AGE-915: the replayed Fish Brain routes must not read the wall clock. Their rule rows are approved until 2026-12-31, so
// without pinReplay's fixed clock 12 tests in tests/test_fish_brain_route.mjs fail from January 1, 2027, whatever the code
// did. This runs that whole file with the wall clock moved past that date, so CI catches a lost or broken pin on any day.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {sqliteUnavailable} from './_advisor_d1.mjs';

/** Loaded before the file under test: every read of the clock is moved, and the clock still runs. */
const movedClock = iso => `data:text/javascript,${encodeURIComponent(`
  const Real = Date, offset = ${Date.parse(iso)} - Real.now();
  globalThis.Date = class Date extends Real {
    constructor(...args) { if (args.length) super(...args); else super(Real.now() + offset); }
    static now() { return Real.now() + offset; }
  };`)}`;
const node = (iso, ...args) => {
  const {NODE_TEST_CONTEXT: _, ...env} = process.env;   // the child is its own test run, not a part of this one
  return spawnSync(process.execPath, ['--import', movedClock(iso), ...args], {cwd: fileURLToPath(new URL('..', import.meta.url)), env, encoding: 'utf8'});
};

for (const iso of ['2027-01-01T08:00:00Z', '2027-04-01T07:00:00Z']) {
  test(`the Fish Brain route tests pass with the wall clock at ${iso}`, {skip: sqliteUnavailable || false}, () => {
    assert.equal(node(iso, '-p', 'new Date().toISOString().slice(0, 10) + Date.now().toString().slice(0, 4)').stdout.trim(),
      iso.slice(0, 10) + String(Date.parse(iso)).slice(0, 4), 'the clock moved');
    const run = node(iso, '--test', '--test-reporter=tap', 'tests/test_fish_brain_route.mjs');
    const count = name => Number(run.stdout.match(new RegExp(`^# ${name} (\\d+)$`, 'm'))?.[1]);
    const failed = run.stdout.split('\n').filter(line => /^\s*not ok/.test(line)).join('\n');
    assert.deepEqual([run.status, count('fail'), count('skipped')], [0, 0, 0], failed || run.stderr);
    assert.ok(count('pass') > 12, `the route tests ran: ${count('pass')}`);
  });
}
