// pnpm check:probes: which class probes a change runs, and when a probe counts as passed.
import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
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

// Run the stock CLI with a tiny offline fixture at the existing SW probe path.
// This tests real index/object behavior without app dependencies or a probe override.
const runner = fileURLToPath(new URL('../scripts/check-probes.mjs', import.meta.url));
const binding = /^TESTED tree=([a-f0-9]{40}) head=([a-f0-9]{40}) certifies=(none|[a-f0-9]{40}) base=([a-f0-9]{40})$/;
const unknown = /^TESTED tree=unknown head=(unknown|[a-f0-9]{40}) certifies=none base=(unknown|[a-f0-9]{40})$/;
const sw = 'dist/sw.js';
const probe = 'tests/test_sw.mjs';
const original = '// original\n';

const cases = [
  ['M01 working edit selects a probe', 0, ({write}) => write(sw, '// edit'), /SELECTED 1 of 4: sw-catch/],
  ['a checkout save during a probe does not change its input bytes', 0, ({dir, write, git}) => {
    // Simulate an editor save once the probe starts. The certified HEAD has
    // the committed bytes, not the new bytes in the caller's checkout.
    write(sw, '// committed\n');
    write(probe, `import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import test from 'node:test';
test('catch fixture', () => {
  writeFileSync(${JSON.stringify(join(dir, sw))}, '// editor save\\n');
  assert.equal(readFileSync(new URL('../${sw}', import.meta.url), 'utf8'), '// committed\\n');
});
`);
    git('add', sw, probe);
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'probe inputs');
  }, /RESULT PASS exit=0: 1 of 1 probes passed/, [], 'HEAD^', ({dir, git, out}) => {
    assert.equal(out.split('\n')[0].match(binding)[3], git('rev-parse', 'HEAD'));
    assert.equal(readFileSync(join(dir, sw), 'utf8'), '// editor save\n');
  }],
  ['checkout byte conversion refuses rather than certifying different inputs', 4, ({write}) => {
    // Git stores LF in the tree; a checkout filter materializes CRLF instead.
    write('.gitattributes', `${sw} text eol=crlf\n`);
    write(sw, '// edit\n');
  }, /REFUSE-GIT.*checkout changed the tested bytes for dist\/sw\.js/, [], 'HEAD', ({out}) => {
    assert.doesNotMatch(out, /Probe ok|PROBE FAILED/);
  }],
  ['M05 staged rename selects the missing test', 1, ({git}) => git('mv', probe, 'moved.mjs'), /PROBE FAILED/],
  ['M06 unstaged rename selects the missing test', 1, ({dir}) => renameSync(join(dir, probe), join(dir, 'moved.mjs')), /PROBE FAILED/],
  ['M11 staged-hidden covered edit refuses before tests', 2, ({hide}) => hide(sw), /REFUSE-MIXED.*dist\/sw\.js/],
  ['M12 staged-hidden unrelated edit is still an empty diff', 3, ({hide}) => hide('notes'), /REFUSE-NOTHING/],
  ['M14 unrelated path with a newline is one changed path', 0, ({write}) => write('new\nnotes', 'x'), /CHANGED n=1\nSELECTED 0 of 4/],
  ['M18 empty diff refuses instead of passing zero probes', 3, () => {}, /REFUSE-NOTHING/],
  ['M19 invalid base does not fall back to all tests', 4, () => {}, /REFUSE-GIT/, [], 'no-such-ref'],
  ['M20 invalid flag does not silently select', 4, () => {}, /REFUSE-GIT.*usage error/, ['--bogus']],
  ['M22 force-added ignored file does not appear mixed', 0, ({write, git}) => {
    write('ignored', 'fixture');
    git('add', '-f', 'ignored');
  }, /CHANGED n=1\nSELECTED 0 of 4/],
  ['M22 staged removal followed by recreation refuses', 2, ({write, git}) => {
    git('rm', sw);
    write(sw, original);
  }, /REFUSE-MIXED.*dist\/sw\.js/],
];

for (const [name, expected, arrange, receipt, args = [], base = 'HEAD', verify] of cases) {
  test(name, t => {
    const dir = mkdtempSync(join(tmpdir(), 'probes-contract-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const {NODE_TEST_CONTEXT: _testContext, ...env} = process.env;
    const spawn = (cmd, argv) => spawnSync(cmd, argv, {
      cwd: dir, encoding: 'utf8', env: {...env, PROBES_BASE: base},
    });
    const git = (...argv) => {
      const r = spawn('git', argv);
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    const write = (file, bytes) => {
      mkdirSync(dirname(join(dir, file)), {recursive: true});
      writeFileSync(join(dir, file), bytes);
    };
    git('init', '-q', '-b', 'main');
    mkdirSync(join(dir, 'tests'));
    mkdirSync(join(dir, 'dist'));
    write(sw, original);
    write('notes', original);
    write('.gitignore', 'ignored\n');
    write(probe, "import test from 'node:test'; test('catch', () => {});\n");
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base');
    const hide = file => {
      write(file, '// staged\n');
      git('add', file);
      write(file, original);
    };
    arrange({dir, git, write, hide});
    // M21: a refusal must not leak the working-only blob or mutate the real
    // index. Use an unrelated file so the M11 covered-path decision is unchanged.
    if (name.startsWith('M11')) write('working-only', 'working-only bytes');
    const realIndex = readFileSync(join(dir, '.git/index'));
    const r = spawn(process.execPath, [runner, ...args]);
    const out = r.stdout + r.stderr;
    assert.match(r.stdout.split('\n')[0], expected === 4 ? unknown : binding, out);
    assert.equal(r.status, expected, out);
    assert.match(out, receipt);
    assert.deepEqual(readFileSync(join(dir, '.git/index')), realIndex);
    verify?.({dir, git, out: r.stdout});
    if (name.startsWith('M11')) {
      const blob = git('hash-object', 'working-only');
      assert.notEqual(spawn('git', ['cat-file', '-e', blob]).status, 0);
      assert.doesNotMatch(out, /Probe ok|PROBE FAILED/);
      git('restore', '--staged', sw);
      const retry = spawn(process.execPath, [runner]);
      assert.equal(retry.status, 0, retry.stdout + retry.stderr);
      assert.match(retry.stdout, /CHANGED n=1\nSELECTED 0 of 4/);
    }
    if (name.startsWith('M18')) {
      const [, tree, head, certifies, fork] = r.stdout.split('\n')[0].match(binding);
      assert.equal(tree, git('rev-parse', 'HEAD^{tree}'));
      assert.equal(head, git('rev-parse', 'HEAD'));
      assert.equal(certifies, head);
      assert.equal(fork, head);
      const help = spawn(process.execPath, [runner, '--help']);
      assert.equal(help.status, 0);
      assert.match(help.stdout, /^TESTED tree=/);
      assert.match(help.stdout, /Usage:/);
      const all = spawn(process.execPath, [runner, '--all']);
      assert.equal(all.status, 1, all.stdout + all.stderr);
      assert.match(all.stdout, /^TESTED tree=.*\nCHANGED n=0\nSELECTED 4 of 4:/);
    }
  });
}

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
