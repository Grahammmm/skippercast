#!/usr/bin/env node
// Class probes for the fast check (pnpm check:probes, chained into check:fast).
// Each probe is an existing repo test that re-enacts one closed review finding
// (CHECK-THEN-ACT, INTERRUPTION, QUEUED-LATER, STALE-READER, FAIL-OPEN ...).
// A probe runs when the change touches one of its paths; --all runs every probe.
// A probe passes only when its runner reports at least one passed test and no
// failed, skipped or todo test: a filter that matches nothing is a failure.
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export const PROBES = [
  {
    cls: 'INTERRUPTION', id: 'binding-receipt-interrupted-write',
    what: 'a regional binding receipt cut short by a failed write leaves no file and the retry succeeds',
    paths: ['scripts/relief/regional_binding_receipt.py'],
    py: 'tests/unit/test_regional_binding_receipt.py::test_interrupted_write_does_not_consume_destination',
  },
  {
    cls: 'FAIL-OPEN', id: 'binding-receipt-refusals',
    what: 'every refused regional binding (wrong region, pin, audit failure, missing, outside custody) writes no receipt',
    paths: ['scripts/relief/regional_binding_receipt.py'],
    py: 'tests/unit/test_regional_binding_receipt.py::test_refusal_emits_no_binding',
  },
  {
    cls: 'QUEUED-LATER', id: 'advisor-preview-refusal-never-queued',
    what: 'a text refused while the relay is down during the private preview is never held, so a later release sends nothing',
    paths: ['server/advisor/consumer.ts', 'server/advisor/gate.ts', 'server/advisor/channels/'],
    node: 'tests/test_advisor_outbound.mjs', pattern: 'with the relay down the preview refuses',
  },
  {
    cls: 'STALE-READER', id: 'sw-catch-rows-never-served',
    what: 'the service worker never answers with catch rows, from a saved copy, a trip pack or a fresh network response',
    paths: ['dist/sw.js', 'server/catch-boundary.ts'],
    node: 'tests/test_sw.mjs', pattern: 'catch',
  },
];

const matches = (file, path) => (path.endsWith('/') ? file.startsWith(path) : file === path);
const RUNNER = ['scripts/check-probes.mjs', 'tests/test_check_probes.mjs'];

// A probe's own test file is one of its triggers: a test-only edit must not
// quietly remove the protection.
export const probeTestFile = p => p.node ?? p.py.split('::')[0];

// A change to the probe list or this runner runs every probe.
export function selectProbes(changed, probes = PROBES) {
  if (changed.some(file => RUNNER.includes(file))) return probes;
  return probes.filter(p => changed.some(file =>
    file === probeTestFile(p) || p.paths.some(path => matches(file, path))));
}

// Read the runner's own summary; never trust the exit code alone.
export function judge(kind, output, status) {
  const count = re => Number((output.match(re) ?? [])[1] ?? 0);
  let passed, failed, other;
  if (kind === 'node') {
    passed = count(/^# pass (\d+)/m);
    failed = count(/^# fail (\d+)/m) + count(/^# cancelled (\d+)/m);
    other = count(/^# skipped (\d+)/m) + count(/^# todo (\d+)/m);
  } else {
    passed = count(/(\d+) passed/);
    failed = count(/(\d+) failed/) + count(/(\d+) errors?\b/);
    other = count(/(\d+) skipped/) + count(/(\d+) xfailed/) + count(/(\d+) deselected/);
  }
  const ok = status === 0 && passed > 0 && failed === 0 && other === 0;
  return {ok, why: ok ? `${passed} passed` : `exit ${status}, ${passed} passed, ${failed} failed, ${other} skipped/unrun`};
}

// --no-renames: a moved file counts at BOTH paths, so moving a probe's test
// away from its configured path still runs (and fails) that probe.
export function changedFiles(base, cwd = process.cwd()) {
  const git = args => {
    const r = spawnSync('git', args, {encoding: 'utf8', cwd});
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
    return r.stdout.split('\n').filter(Boolean);
  };
  const [mergeBase] = git(['merge-base', base, 'HEAD']);
  return [...new Set([
    ...git(['diff', '--name-only', '--no-renames', mergeBase, 'HEAD']),
    ...git(['diff', '--name-only', '--no-renames', 'HEAD']),
    ...git(['ls-files', '--others', '--exclude-standard']),
  ])];
}

function python() {
  if (process.env.PYTHON) return process.env.PYTHON;
  return existsSync('.venv/bin/python') ? '.venv/bin/python' : 'python3';
}

export function runProbe(p) {
  const [cmd, args] = p.node
    ? [process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=${p.pattern}`, p.node]]
    : [python(), ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', p.py]];
  const r = spawnSync(cmd, args, {encoding: 'utf8', env: {...process.env, FORCE_COLOR: '0', NO_COLOR: '1'}});
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? String(r.error) : ''}`;
  return {...judge(p.node ? 'node' : 'py', output, r.status ?? 1), output};
}

function main(argv) {
  const all = argv.includes('--all');
  const base = process.env.PROBES_BASE ?? 'origin/main';
  let chosen;
  if (all) chosen = PROBES;
  else {
    try {
      chosen = selectProbes(changedFiles(base));
    } catch (err) {
      console.error(`Probes: cannot list changed files against ${base} (${err.message}); running all probes.`);
      chosen = PROBES;
    }
  }
  if (chosen.length === 0) {
    console.log(`Probes: no probe-covered file changed against ${base} (0 of ${PROBES.length} run; --all runs every probe).`);
    return 0;
  }
  let failed = 0;
  for (const p of chosen) {
    const r = runProbe(p);
    if (r.ok) console.log(`Probe ok   [${p.cls}] ${p.id}: ${r.why}`);
    else {
      failed += 1;
      console.error(`${r.output.trimEnd()}\nPROBE FAILED [${p.cls}] ${p.id}: ${p.what} (${r.why}; ${p.py ?? `${p.node} -- ${p.pattern}`})`);
    }
  }
  console.log(`Probes: ${chosen.length - failed} of ${chosen.length} passed.`);
  return failed === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(main(process.argv.slice(2)));
