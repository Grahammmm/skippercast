#!/usr/bin/env node
// Class probes for the fast check (pnpm check:probes, chained into check:fast).
// Each probe is an existing repo test that re-enacts one closed review finding
// (CHECK-THEN-ACT, INTERRUPTION, QUEUED-LATER, STALE-READER, FAIL-OPEN ...).
// A probe runs when the change touches one of its paths; --all runs every probe.
// A probe passes only when its runner reports at least one passed test and no
// failed, skipped or todo test: a filter that matches nothing is a failure.
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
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

const nulPaths = text => text.split('\0').filter(Boolean);
// Git's alternates accept a C-quoted path, including a literal list delimiter.
const quoteGitPath = path => `"${path.replace(/["\\\n\r\t]/g, c =>
  ({'\n': '\\n', '\r': '\\r', '\t': '\\t'}[c] ?? `\\${c}`))}"`;

function snapshot(base, cwd, identity) {
  const git = (args, env = process.env, input) => {
    // Disable split indexes so a temporary index cannot create a shared sidecar.
    const r = spawnSync('git', ['-c', 'core.splitIndex=false', ...args],
      {cwd, env, input, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024});
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.error?.message ?? r.stderr.trim()}`);
    return r.stdout;
  };
  const rev = ref => git(['rev-parse', '--verify', '--end-of-options', ref]).trim();
  identity.head = rev('HEAD^{commit}');
  const headTree = rev(`${identity.head}^{tree}`);
  identity.base = git(['merge-base', rev(`${base}^{commit}`), identity.head]).trim();
  const baseTree = rev(`${identity.base}^{tree}`);
  const gitPath = name => git(['rev-parse', '--path-format=absolute', '--git-path', name]).replace(/\r?\n$/, '');
  const realIndex = gitPath('index');
  const alternates = [quoteGitPath(gitPath('objects')), process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES]
    .filter(Boolean).join(delimiter);
  const temp = mkdtempSync(join(tmpdir(), 'check-probes-'));
  try {
    const objects = join(temp, 'objects');
    mkdirSync(objects);
    const env = {...process.env, GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates};
    const work = {...env, GIT_INDEX_FILE: join(temp, 'working-index')};
    const staged = {...env, GIT_INDEX_FILE: join(temp, 'staged-index')};
    if (existsSync(realIndex)) copyFileSync(realIndex, staged.GIT_INDEX_FILE);
    else git(['read-tree', '--empty'], staged);
    const indexTree = git(['write-tree'], staged).trim();
    const diff = (left, right, ...options) => nulPaths(git(
      ['diff-tree', '--no-renames', '-r', '--name-only', '-z', ...options, left, right], work));
    git(['read-tree', identity.head], work);
    git(['add', '-A', '--', ':/'], work);
    // HEAD seeding sees staged removals recreated on disk. Restore visibility
    // only for ignored additions the real index explicitly force-added.
    const added = new Set(diff(headTree, indexTree, '--diff-filter=A'));
    if (added.size) {
      const ignored = nulPaths(git(['ls-files', '--full-name', '--others', '--ignored', '--exclude-standard', '-z', '--', ':/'], work))
        .filter(file => added.has(file));
      if (ignored.length) git(['--literal-pathspecs', 'add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'],
        work, `${ignored.join('\0')}\0`);
    }
    const tree = git(['write-tree'], work).trim();
    const stagedPaths = new Set(diff(headTree, indexTree));
    const mixed = diff(indexTree, tree).filter(file => stagedPaths.has(file) && selectProbes([file]).length);
    return {tree, headTree, mixed, changed: diff(baseTree, tree)};
  } finally {
    rmSync(temp, {recursive: true, force: true});
  }
}

export function changedFiles(base, cwd = process.cwd()) {
  return snapshot(base, cwd, {}).changed;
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
  const all = argv.length === 1 && argv[0] === '--all';
  const help = argv.length === 1 && argv[0] === '--help';
  const result = (type, exit, why) => {
    console.log(`RESULT ${type} exit=${exit}: ${why}`);
    return exit;
  };
  const identity = {head: 'unknown', base: 'unknown'};
  const tested = (tree = 'unknown', certifies = 'none') =>
    console.log(`TESTED tree=${tree} head=${identity.head} certifies=${certifies} base=${identity.base}`);
  if (help || (argv.length && !all)) {
    tested();
    const usage = 'Usage: pnpm check:probes [--all | --help]';
    return help ? result('PASS', 0, usage) : result('REFUSE-GIT', 4, `usage error; ${usage}`);
  }
  let state;
  try {
    state = snapshot(process.env.PROBES_BASE ?? 'origin/main', process.cwd(), identity);
  } catch (err) {
    tested();
    return result('REFUSE-GIT', 4, err.message);
  }
  const {tree, headTree, changed, mixed} = state;
  tested(tree, tree === headTree ? identity.head : 'none');
  console.log(`CHANGED n=${changed.length}`);
  if (mixed.length) return result('REFUSE-MIXED', 2,
    `staged and working files differ on covered paths ${JSON.stringify(mixed)}; commit or stash so one tree is tested`);
  if (!all && !changed.length) return result('REFUSE-NOTHING', 3,
    `nothing to check against ${identity.base}; staged-but-reverted changes are not in the working tree`);
  const chosen = all ? PROBES : selectProbes(changed);
  console.log(`SELECTED ${chosen.length} of ${PROBES.length}: ${chosen.map(p => p.id).join(', ') || '(none: no changed path is covered)'}`);
  let failed = 0;
  for (const p of chosen) {
    const r = runProbe(p);
    if (r.ok) console.log(`Probe ok   [${p.cls}] ${p.id}: ${r.why}`);
    else {
      failed += 1;
      console.error(`${r.output.trimEnd()}\nPROBE FAILED [${p.cls}] ${p.id}: ${p.what} (${r.why}; ${p.py ?? `${p.node} -- ${p.pattern}`})`);
    }
  }
  return result(failed ? 'FAIL' : 'PASS', failed ? 1 : 0, `${chosen.length - failed} of ${chosen.length} probes passed`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
