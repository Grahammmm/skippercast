#!/usr/bin/env node
// Class probes for the fast check (pnpm check:probes, chained into check:fast).
// Each probe is an existing repo test that re-enacts one closed review finding
// (CHECK-THEN-ACT, INTERRUPTION, QUEUED-LATER, STALE-READER, FAIL-OPEN ...).
// A probe runs when the change touches one of its paths; --all runs every probe.
// A probe passes only when its runner reports at least one passed test and no
// failed, skipped or todo test: a filter that matches nothing is a failure.
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join, resolve, sep} from 'node:path';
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

const inside = (path, root) => path === root || path.startsWith(root + sep);

function linkDependencies(source, root) {
  const deps = join(source, 'node_modules');
  const bound = join(root, 'node_modules');
  if (existsSync(bound)) return;
  const optionalRealpath = path => {
    try {
      return realpathSync(path);
    } catch (err) {
      if (err.code === 'ENOENT') return null; // Absent optional dependency.
      throw err;
    }
  };
  const depsTarget = optionalRealpath(deps);
  if (depsTarget === null) return;

  // Check links throughout the dependency graph before spawning. The ESM
  // readback alone does not check CommonJS loads. Use canonical directories
  // to scan shared package stores once and terminate directory-link cycles.
  const pending = [];
  const seen = new Set();
  const enqueue = (target, entry, linked = false) => {
    if (inside(target, source) && !inside(target, deps)) {
      throw new Error(`node_modules links into the caller checkout: ${entry || '.'}`);
    }
    if (!seen.has(target) && (!linked || statSync(target).isDirectory())) {
      seen.add(target);
      pending.push([target, entry]);
    }
  };
  enqueue(depsTarget, '');
  while (pending.length) {
    const [dir, entry] = pending.pop();
    for (const child of readdirSync(dir, {withFileTypes: true})) {
      const path = join(dir, child.name);
      const name = join(entry, child.name);
      if (child.isDirectory()) enqueue(path, name);
      else if (child.isSymbolicLink()) {
        const target = optionalRealpath(path);
        if (target !== null) enqueue(target, name, true);
      }
    }
  }
  symlinkSync(depsTarget, bound, 'dir');
}

function writeReadback(root) {
  const bind = join(root, '.probe-bind');
  mkdirSync(bind); // Refuse a tracked collision rather than overwriting tested bytes.
  mkdirSync(join(root, '.pytest-tmp'));
  writeFileSync(join(bind, 'probe_bind.py'), `import os
import sys

def pytest_sessionfinish(session):
    source = os.environ['PROBES_SOURCE']
    for module in tuple(sys.modules.values()):
        path = getattr(module, '__file__', None)
        if not path:
            continue
        path = os.path.realpath(path)
        if path.startswith(source + os.sep):
            name = os.path.relpath(path, source)
            if name.split(os.sep, 1)[0] not in ('node_modules', '.venv'):
                print(f'executed bytes outside the tested tree: {name}', file=sys.stderr)
                session.exitstatus = 1
                break
`);
  writeFileSync(join(bind, 'hook.mjs'), `import {register} from 'node:module';
register('./resolve.mjs', import.meta.url);
`);
  writeFileSync(join(bind, 'resolve.mjs'), `import {realpathSync} from 'node:fs';
import {relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
const source = process.env.PROBES_SOURCE;
export async function resolve(specifier, context, next) {
  const result = await next(specifier, context);
  if (result.url?.startsWith('file:')) {
    const path = realpathSync(fileURLToPath(result.url));
    if (path.startsWith(source + sep)) {
      const name = relative(source, path);
      if (name.split(sep)[0] !== 'node_modules') {
        throw new Error('executed bytes outside the tested tree: ' + name);
      }
    }
  }
  return result;
}
`);
}

function snapshot(base, cwd, identity, use = state => state) {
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
    const materialize = () => {
      const root = realpathSync(temp) + sep + 'tree';
      mkdirSync(root);
      git(['checkout-index', '--all', '--ignore-skip-worktree-bits', `--prefix=${root}${sep}`], work);
      // Checkout filters, submodules or links back to the caller may give
      // different bytes than the selected tree. Verify before spawning probes.
      const format = git(['rev-parse', '--show-object-format']).trim();
      for (const entry of nulPaths(git(['ls-tree', '-r', '-z', tree], work))) {
        const tab = entry.indexOf('\t');
        const [mode, type, oid] = entry.slice(0, tab).split(' ');
        const name = entry.slice(tab + 1);
        const file = join(root, name);
        if (type !== 'blob') throw new Error(`cannot materialize ${name} from the tested tree`);
        const st = lstatSync(file);
        const link = mode === '120000';
        if (link ? !st.isSymbolicLink() || !realpathSync(file).startsWith(root + sep)
          : !st.isFile() || Boolean(st.mode & 0o100) !== (mode === '100755')) {
          throw new Error(`cannot bind ${name} to the tested tree`);
        }
        const bytes = link ? readlinkSync(file, {encoding: 'buffer'}) : readFileSync(file);
        const actual = createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        if (actual !== oid) throw new Error(`checkout changed the tested bytes for ${name}`);
      }
      // Toolchain dependencies are external to the Git tree; never link project sources.
      linkDependencies(realpathSync(cwd), root);
      writeReadback(root);
      return root;
    };
    return use({tree, headTree, mixed, changed: diff(baseTree, tree)}, materialize);
  } finally {
    rmSync(temp, {recursive: true, force: true});
  }
}

export function changedFiles(base, cwd = process.cwd()) {
  return snapshot(base, cwd, {}).changed;
}

function python(source) {
  const configured = process.env.PYTHON;
  if (configured) return configured.includes(sep) ? resolve(source, configured) : configured;
  const venv = join(source, '.venv', 'bin', 'python');
  return existsSync(venv) ? venv : 'python3';
}

export function runProbe(p, cwd = process.cwd(), source = cwd) {
  const [cmd, args] = p.node
    ? [process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=${p.pattern}`, p.node]]
    : [python(source), ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', p.py]];
  const env = {...process.env, FORCE_COLOR: '0', NO_COLOR: '1'};
  if (cwd !== source) {
    const bind = join(cwd, '.probe-bind');
    env.PROBES_SOURCE = realpathSync(source);
    env.PROBES_ROOT = cwd;
    if (p.node) {
      env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${pathToFileURL(join(bind, 'hook.mjs')).href}`]
        .filter(Boolean).join(' ');
    } else {
      // Prefer the bound src/ to the caller interpreter's editable install.
      env.PYTHONPATH = [join(cwd, 'src'), bind].join(delimiter);
      env.PYTHONDONTWRITEBYTECODE = '1';
      args.splice(-1, 0, '-p', 'probe_bind', `--basetemp=${join(cwd, '.pytest-tmp')}`);
    }
  }
  const r = spawnSync(cmd, args, {cwd, encoding: 'utf8', env});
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
  let state, runs;
  try {
    const cwd = process.cwd();
    ({state, runs} = snapshot(process.env.PROBES_BASE ?? 'origin/main', cwd, identity, (bound, materialize) => {
      if (bound.mixed.length || (!all && !bound.changed.length)) return {state: bound, runs: []};
      const chosen = all ? PROBES : selectProbes(bound.changed);
      const root = chosen.length ? materialize() : null;
      return {state: bound, runs: chosen.map(p => [p, runProbe(p, root, cwd)])};
    }));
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
  console.log(`SELECTED ${runs.length} of ${PROBES.length}: ${runs.map(([p]) => p.id).join(', ') || '(none: no changed path is covered)'}`);
  let failed = 0;
  for (const [p, r] of runs) {
    if (r.ok) console.log(`Probe ok   [${p.cls}] ${p.id}: ${r.why}`);
    else {
      failed += 1;
      console.error(`${r.output.trimEnd()}\nPROBE FAILED [${p.cls}] ${p.id}: ${p.what} (${r.why}; ${p.py ?? `${p.node} -- ${p.pattern}`})`);
    }
  }
  return result(failed ? 'FAIL' : 'PASS', failed ? 1 : 0, `${runs.length - failed} of ${runs.length} probes passed`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
