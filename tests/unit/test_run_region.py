"""scripts/relief/run_region.py: the guarded per-region stage runner (DATA-LIVE-6).

The runner is the only thing between a held-data build and the shared box, so each test pins one
contract a careless edit could break. region.py is replaced by a stub that logs its argv and
exits with a scripted code; no test starts a real stage.
"""
import hashlib
import json
import os
import re
import sys
from pathlib import Path

import pytest

from scripts.relief import morro_stage_preview as PREVIEW, rebuild_plan as report_cli, run_region as RR
from skippercast.relief import receipts
from tests._stage_policy import declare_stage_region
from tests._support import ROOT, fake_shots_browser


STAGE_ORDER = ['select', 'mosaic', 'tiles', 'zone', 'digests', 'inventory', 'contours', 'nearshore_vectors', 'package',
               'status', 'shots', 'status', 'qa', 'envelope']
ZONE_ARGS = ['--coarse', '/in/coarse.tif', '--water', '/in/water.geojson', '--coarse-source', 'src-1']
GEN = 'a' * 64
SHOT_GEN = 'b' * 64
RELEASE = b'{"example":true}\n'
STUB = '''\
import json, os, resource, sys
from pathlib import Path
here = os.path.dirname(os.path.abspath(__file__))
stage = sys.argv[1]
with open(os.path.join(here, 'calls.jsonl'), 'a') as log:
    log.write(json.dumps(sys.argv[1:]) + '\\n')
with open(os.path.join(here, 'nofile.jsonl'), 'a') as log:  # the open-file limit the stage inherited
    log.write(json.dumps([stage, *resource.getrlimit(resource.RLIMIT_NOFILE)]) + '\\n')
plan = json.load(open(os.path.join(here, 'codes.json')))
trip = plan.get('trip_after')
if trip == stage:  # a guard condition appearing while the stage runs
    open(plan['trip_file'], 'w').close()
args = sys.argv[2:]
region = args[args.index('--region') + 1]
out = Path(args[args.index('--out') + 1]) / region
if stage == 'package':
    release = out / 'release' / ('a' * 64) / 'release.json'
    release.parent.mkdir(parents=True, exist_ok=True)
    release.write_bytes(b'{"example":true}\\n')
if stage == 'status':
    rows = [{'key': key, 'state': 'done', 'generation': digit * 64}
            for key, digit in [('package', 'a'), ('shots', 'b')]]
    for row in rows:
        row.update(plan.get('status', {}).get(row['key'], {}))
    print(json.dumps({'region': region, 'stages': rows}))
sys.exit(plan.get('codes', {}).get(stage, 0))
'''
PACKET_STUB = '''\
import json, sys
from pathlib import Path
here = Path(sys.argv[0]).parent
with (here / 'calls.jsonl').open('a') as log:
    log.write(json.dumps(['r8 packet', *sys.argv[1:]]) + '\\n')
code = json.loads((here / 'codes.json').read_text())['codes'].get('r8 packet', 0)
if code == 0:
    region = sys.argv[-1]
    print(f'READY {region}\\n  qa.json sha256: {"b" * 64}\\n  land_leak_pct: 0\\n'
          f'APPROVED release {region} envelope={"a" * 64}')
elif code == 1:
    print(f'NOT READY {sys.argv[-1]}: qa.json does not match envelope')
elif code == 2:
    print('packet could not read the evidence', file=sys.stderr)
sys.exit(code)
'''


class Box:
    """A temporary host: OUT, a fake region.py, stop files and a scripted /proc."""

    def __init__(self, root):
        self.root = root
        self.out = root / 'out'
        self.out.mkdir()
        self.stub_dir = root / 'stub'
        self.stub_dir.mkdir()
        (self.stub_dir / 'region.py').write_text(STUB)
        (self.stub_dir / 'r8_packet.py').write_text(PACKET_STUB)
        self.codes({})
        self.basemap = root / 'basemap.pmtiles'
        self.basemap.touch()
        self.local_stop = root / 'LOCAL-STOP'
        self.unitfeed_stop = root / 'UNITFEED-STOP'
        self.proc = root / 'proc'
        self.proc.mkdir()
        self.pressure_cpu = self.proc / 'pressure' / 'cpu'
        self.pressure_cpu.parent.mkdir()
        self.pressure_cpu.write_text('some avg10=1.00 avg60=1.00 avg300=1.00 total=1000\n')
        self.slots = root / 'slots'
        self.free = {'/': 900 * RR.GB, '/mnt/agentorange-backup': 900 * RR.GB}
        self.nofile = (65536, 65536)  # a scripted RLIMIT_NOFILE: no test changes pytest's own limit by default
        self.nofile_sets = []
        self.node_modules = root / 'node_modules'  # a checkout that can run shots
        self.sleeps = []  # a scripted clock for the mid-run pressure wait: no test really sleeps
        self.on_sleep = None
        for name in RR.SHOTS_PACKAGES:
            (self.node_modules / name).mkdir(parents=True)
            (self.node_modules / name / 'package.json').write_text('{}')
        browsers = fake_shots_browser(self.node_modules, root / 'browsers')
        self.cfg = RR.Config(region_py=self.stub_dir / 'region.py', stop_files=(self.local_stop, self.unitfeed_stop),
                             r8_packet_py=self.stub_dir / 'r8_packet.py',
                             proc_root=str(self.proc), prefix=(), pid=424242, slot_dir=self.slots,
                             basemap_roots=(self.root,), host_policy=root / 'policy.yaml',
                             free_bytes=lambda path: self.free[path],
                             get_open_files=lambda: self.nofile, set_open_files=self.set_nofile,
                             is_mount=lambda path: True, node_modules=self.node_modules, sleep=self.sleep,
                             browsers_path=browsers)

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        if self.on_sleep:
            self.on_sleep(len(self.sleeps))

    def set_nofile(self, limits):
        self.nofile_sets.append(limits)
        self.nofile = limits

    def codes(self, codes, **extra):
        (self.stub_dir / 'codes.json').write_text(json.dumps({'codes': codes, **extra}))

    def calls(self):
        log = self.stub_dir / 'calls.jsonl'
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def ran(self):
        return [call[0] for call in self.calls()]

    def fake_process(self, pid, *argv):
        directory = self.proc / str(pid)
        directory.mkdir()
        (directory / 'cmdline').write_bytes(b'\0'.join(a.encode() for a in argv) + b'\0')

    def run(self, *args, region='morro-bay', through='envelope'):
        stage = RR.STAGES.index(through)
        required = [*(ZONE_ARGS if stage >= RR.STAGES.index('zone') else []),
                    *(['--basemap', str(self.basemap)] if stage >= RR.STAGES.index('shots') else [])]
        return RR.main([region, '--out', str(self.out), '--through', through, *required, *args], self.cfg)

    def out_tree(self):
        return sorted(str(p.relative_to(self.out)) for p in self.out.rglob('*'))


@pytest.fixture
def box(tmp_path, monkeypatch):
    monkeypatch.delenv('SC_RELIEF_NORM', raising=False)
    monkeypatch.delenv('SC_RELIEF_OUT', raising=False)
    return Box(tmp_path)


def record_doc(**fields):
    return {'schema': 'sc-run-inputs/1', 'region': 'morro-bay', 'inputs': {},
            'coarse_source': None, 'coarse_date': None, 'norm': None, **fields}


def test_explicit_shots_runtime_visible_in_dry_run_and_forwarded_only_to_shots(box, capsys):
    node = box.root / 'node22'
    node.touch()
    assert box.run('--node', str(node), '--dry-run', through='shots') == 0
    assert f'--node {node}' in capsys.readouterr().out
    assert not box.calls()
    assert box.run('--node', str(node), through='shots') == 0
    assert [c for c in box.calls() if '--node' in c] == [
        ['shots', '--region', 'morro-bay', '--out', str(box.out), '--basemap', str(box.basemap), '--node', str(node)],
    ]


@pytest.mark.parametrize('package', RR.SHOTS_PACKAGES)
def test_a_checkout_without_the_shots_packages_is_refused_before_the_first_stage(box, capsys, package):
    # A fresh producer worktree without node_modules used to fail only at shots, hours after select.
    (box.node_modules / package / 'package.json').unlink()
    assert box.run(through='envelope') == RR.EXIT_REFUSED
    out = capsys.readouterr().out
    assert 'refused before select' in out and f'shots-runtime: {box.node_modules} has no {package}' in out
    assert box.ran() == [] and box.out_tree() == []


def test_shots_packages_are_needed_only_when_the_chain_reaches_shots(box, capsys):
    for package in RR.SHOTS_PACKAGES:
        (box.node_modules / package / 'package.json').unlink()
    assert box.run(through='package') == 0
    assert 'shots' not in box.ran()
    assert box.run('--dry-run', through='shots') == 0
    out = capsys.readouterr().out
    assert f'REFUSE shots-runtime: {box.node_modules} has no @playwright/test, esbuild' in out
    assert 'a real run would be refused now' in out


def test_explicit_shots_runtime_cannot_resolve_into_the_forbidden_root(box, capsys):
    # An executable override must not bypass the input-path guard via a symlink.
    vault = box.root / 'vault'
    vault.mkdir()
    box.cfg.forbidden_root = str(vault)
    node = vault / 'node'
    node.touch()
    link = box.root / 'node22'
    link.symlink_to(node)
    assert box.run('--node', str(link), through='shots') == RR.EXIT_REFUSED
    assert f'input-path: {link} is under {vault}' in capsys.readouterr().out
    assert not box.calls()


def test_explicit_shots_camera_is_previewed_and_qa_uses_its_receipt(box, capsys):
    camera = ('--shots-camera', '-124.14', '41.28')
    assert box.run(*camera, '--dry-run') == 0
    assert '--lon -124.14 --lat 41.28' in capsys.readouterr().out
    assert not box.calls()

    box.codes({'qa': 1})
    assert box.run(*camera) == 1
    assert [c for c in box.calls() if '--lon' in c or '--lat' in c] == [
        ['shots', '--region', 'morro-bay', '--out', str(box.out), '--basemap', str(box.basemap),
         '--lon', '-124.14', '--lat', '41.28'],
    ]
    qa = next(c for c in box.calls() if c[0] == 'qa')
    assert qa[qa.index('--shots') + 1] == str(box.out / 'morro-bay' / 'shots' / SHOT_GEN / 'shots.json')
    assert 'envelope' not in box.ran()


@pytest.mark.parametrize(('values', 'through', 'error'), [
    (('-124.14',), 'shots', 'expected 2 arguments'),
    (('nan', '41.28'), 'shots', 'WGS84'),
    (('-124.14', 'inf'), 'shots', 'WGS84'),
    (('181', '41.28'), 'shots', 'WGS84'),
    (('-124.14', '-91'), 'shots', 'WGS84'),
    (('-124.14', '41.28'), 'package', 'requires shots'),
])
def test_invalid_shots_camera_stops_before_any_stage(box, capsys, values, through, error):
    with pytest.raises(SystemExit) as exc:
        box.run('--shots-camera', *values, through=through)
    assert exc.value.code == 2
    assert error in capsys.readouterr().err
    assert not box.calls()
    assert not box.out_tree()


def pinned_file(path, content):
    path.write_bytes(content)
    return {'path': str(path), 'sha256': hashlib.sha256(content).hexdigest()}


def run_record(box, doc, *flags, through='select'):
    # The record lives elsewhere than cwd: its paths still obey the normal CLI rules.
    path = box.stub_dir / 'inputs.json'
    path.write_bytes(doc if isinstance(doc, bytes) else json.dumps(doc, indent=2).encode() + b'\n')
    return RR.main(['morro-bay', '--out', str(box.out), '--through', through, '--inputs', str(path), *flags], box.cfg)


@pytest.fixture
def no_record_guards(monkeypatch):
    def unexpected_guard(*args, **kwargs):
        pytest.fail('record refusal must precede the run guards')

    monkeypatch.setattr(RR, 'check_guards', unexpected_guard)
    monkeypatch.setattr(RR, 'other_runs', unexpected_guard)


@pytest.mark.parametrize('doc', [
    b'{', b'{"region":"a","region":"b"}', [], record_doc(extra=True),
    {key: value for key, value in record_doc().items() if key != 'norm'},
    record_doc(schema='sc-run-inputs/2'), record_doc(region='other'), record_doc(inputs=[]),
    record_doc(norm=42), record_doc(inputs={'region_config': {'path': 'x', 'sha256': GEN}}),
    record_doc(inputs={'water': {'path': [], 'sha256': GEN}}),
    record_doc(inputs={'water': {'path': 'x', 'sha256': GEN, 'extra': 1}}),
    *(record_doc(inputs={'coarse': {'path': 'x', 'sha256': bad}}) for bad in (GEN[:-1], 'g' * 64, 42)),
], ids=['C1: malformed JSON', 'C1: duplicate key', 'C1: wrong root type', 'C1: unknown key',
        'C1: missing key', 'C1: wrong schema', 'C1: wrong region', 'C1: wrong input table type',
        'C1: wrong metadata type', 'C1: unknown input name', 'C1: wrong path type',
        'C1: unknown entry key', 'C1: short hash', 'C1: nonhex hash', 'C1: nonstring hash'])
def test_c1_invalid_record_is_usage_error(box, capsys, no_record_guards, doc):
    # C1: lenient decoding could ignore a typo or let a wrong-region record reach a run guard.
    with pytest.raises(SystemExit) as stop:
        run_record(box, doc, '--dry-run')
    assert type(stop.value) is SystemExit and stop.value.code == 2
    assert capsys.readouterr().out == '' and box.calls() == [] and box.out_tree() == []


@pytest.mark.parametrize('present', [False, True], ids=['C1: missing record', 'C1: unreadable record'])
def test_c1_record_must_be_readable(box, capsys, no_record_guards, monkeypatch, present):
    # C1: an unreadable record must not be treated like no --inputs flag.
    path = box.stub_dir / 'inputs.json'
    message = 'not a regular file'
    if present:
        path.touch()
        def denied(*args):
            raise PermissionError('access denied')
        monkeypatch.setattr(Path, 'read_bytes', denied)
        message = 'access denied'
    with pytest.raises(SystemExit) as stop:
        RR.main(['morro-bay', '--out', str(box.out), '--through', 'select', '--inputs', str(path)], box.cfg)
    assert type(stop.value) is SystemExit and stop.value.code == 2
    assert capsys.readouterr().err.splitlines()[-1] == f'run_region.py: error: --inputs {path}: {message}'
    assert box.calls() == [] and box.out_tree() == []


@pytest.mark.parametrize('field', ['census', 'census_sha256', 'coarse', 'water', 'basemap', 'qa_support', 'provenance',
                                   'coarse_source', 'coarse_date', 'norm'], ids=lambda name: f'C3: duplicate {name}')
def test_c3_record_and_cli_overlap_is_usage_error(box, capsys, no_record_guards, field):
    # C3: even identical or empty explicit flag values must not silently win or lose.
    doc = record_doc(coarse_source='family', coarse_date='2026-01-01', norm='cache', inputs={
        name: {'path': name, 'sha256': GEN} for name in ('census', 'coarse', 'water', 'basemap', 'qa_support', 'provenance')
    })
    flag = '--' + field.replace('_', '-')
    with pytest.raises(SystemExit) as stop:
        run_record(box, doc, flag, GEN if field == 'census_sha256' else '')
    assert type(stop.value) is SystemExit and stop.value.code == 2
    output = capsys.readouterr()
    assert output.err.splitlines()[-1] == (
        f'run_region.py: error: --inputs {box.stub_dir / "inputs.json"}: also supplied {flag} on the command line')
    assert output.out == '' and box.calls() == [] and box.out_tree() == []


@pytest.mark.parametrize('mode', ['full', 'select'], ids=['C2: map pinned options', 'C3: mix nonoverlapping flags'])
def test_c2_pinned_inputs_use_existing_stage_options(box, monkeypatch, mode):
    # C2/C3: bind must precede select, all flags must reach their consumers, and hashing
    # link/.. must read the same bytes the stage opens, not the lexically collapsed path.
    monkeypatch.chdir(box.root)
    monkeypatch.setenv('HOME', str(box.root))
    monkeypatch.setenv('SC_RELIEF_NORM', str(box.root / 'other-cache'))
    child = box.root / 'nested' / 'child'
    child.mkdir(parents=True)
    (box.root / 'link').symlink_to(child)
    (box.root / 'census').write_bytes(b'decoy')
    census = pinned_file(box.root / 'nested' / 'census', b'census')
    census_path = str(box.root / 'link/../census')
    files = {'census': {'path': 'link/../census', 'sha256': census['sha256'].upper()}}
    opts = ('--norm', '~/cache', '--region-config', 'config.json') if mode == 'select' else ()
    common = ['--region', 'morro-bay', '--out', str(box.out)]
    expected = [['census-bind', *common, '--from', census_path, '--sha256', census['sha256']],
                ['select', *common, '--cache', str(box.root / 'cache')]]
    if mode == 'select':
        expected[1] += ['--region-config', str(box.root / 'config.json')]
        assert run_record(box, record_doc(inputs=files), *opts) == 0
        assert box.calls() == expected
    else:
        paths = {name: box.root / name for name in ('coarse', 'water', 'basemap', 'qa_support')}
        files.update({name: pinned_file(path, name.encode()) for name, path in paths.items()})
        files['water']['path'] = '~/water'
        doc = record_doc(inputs=files, coarse_source='family', coarse_date='2026-01-01', norm='~/cache')
        assert run_record(box, doc, through='qa') == 0
        calls = box.calls()
        assert calls[:2] == expected
        assert next(c for c in calls if c[0] == 'zone') == [
            'zone', *common, '--scope', 'public', '--coarse', str(paths['coarse']), '--water', str(paths['water']),
            '--coarse-source', 'family', '--coarse-date', '2026-01-01']
        assert next(c for c in calls if c[0] == 'shots') == ['shots', *common, '--basemap', str(paths['basemap'])]
        root = box.out / 'morro-bay'
        assert calls[-1] == [
            'qa', *common, '--generation', GEN, '--release-sha256', hashlib.sha256(RELEASE).hexdigest(),
            '--elevation', str(root / 'mosaic/public/elevation.tif'),
            '--contributor', str(root / 'mosaic/public/contributor.tif'),
            '--upstream', 'mosaic:public', '--upstream', 'nearshore_vectors:public',
            '--shots', str(root / 'shots' / SHOT_GEN / 'shots.json'), '--support', str(paths['qa_support'])]


@pytest.mark.parametrize('name', ['census', 'coarse', 'water', 'basemap', 'qa_support', 'missing', 'unreadable'],
                         ids=lambda name: f'C2: refuse bad or missing {name}')
def test_c2_each_pin_is_preflighted_before_first_stage(box, capsys, no_record_guards, monkeypatch, name):
    # C2: checking only the inputs for --through would miss a bad late-stage file.
    census = pinned_file(box.root / 'census', b'census')
    path = box.root / name
    if name == 'missing':
        name = 'water'
        problem = f'{path} is missing or not a regular file'
    elif name == 'unreadable':
        name = 'water'
        path.touch()
        file_digest = hashlib.file_digest
        def denied(handle, algorithm):
            if handle.name == str(path):
                raise PermissionError(13, 'access denied')
            return file_digest(handle, algorithm)
        monkeypatch.setattr(hashlib, 'file_digest', denied)
        problem = f'cannot read {path}: access denied'
    else:
        path.write_bytes(b'wrong bytes')
        problem = f'{path} expected sha256 {GEN}, got {hashlib.sha256(b"wrong bytes").hexdigest()}'
    assert run_record(box, record_doc(inputs={'census': census, name: {'path': str(path), 'sha256': GEN}})) == 3
    assert capsys.readouterr().out == f'run_region: refused input {name}: {problem}\n'
    assert box.calls() == [] and box.out_tree() == [] and not box.slots.exists()


@pytest.mark.parametrize('name', ['census', 'coarse', 'water', 'basemap', 'qa_support'])
@pytest.mark.parametrize('dry_run', [False, True])
def test_c2_embedded_nul_input_is_refused_before_guards(box, capsys, no_record_guards, name, dry_run):
    path = 'invalid\x00name'
    doc = record_doc(inputs={name: {'path': path, 'sha256': GEN}})
    assert run_record(box, doc, *(['--dry-run'] if dry_run else [])) == 3
    output = capsys.readouterr()
    detail = f'{RR.spelled(path)!r} is missing or not a regular file'
    if dry_run:
        assert f'  {name}: MISMATCH ({detail})\n' in output.out
    else:
        assert output.out == f'run_region: refused input {name}: {detail}\n'
    assert output.err == '' and box.calls() == [] and box.out_tree() == [] and not box.slots.exists()


@pytest.mark.parametrize('case', ['record', 'coarse', 'basemap', 'norm'], ids=lambda case: f'C2: guard {case}')
def test_c2_record_cannot_expand_existing_read_boundaries(box, capsys, monkeypatch, case):
    # C2: the hash preflight must not open a vault file or an unadmitted basemap.
    path = box.stub_dir / 'inputs.json' if case == 'record' else box.root / case
    box.cfg.forbidden_root = str(path)
    if case == 'record':
        def unexpected_read(*args):
            pytest.fail('must not open the record in the forbidden root')
        monkeypatch.setattr(Path, 'read_bytes', unexpected_read)
    elif case != 'norm':
        def unexpected_hash(*args):
            pytest.fail('must not hash an unadmitted file')
        monkeypatch.setattr(RR.hashlib, 'file_digest', unexpected_hash)
    doc = record_doc()
    expected = f'run_region: refused --inputs: {path} is under {path}'
    if case == 'norm':
        doc['norm'] = str(path)
        expected = f'run_region: refused before select: norm-root: {path} is under {path}'
    elif case != 'record':
        doc['inputs'][case] = pinned_file(path, b'guarded')
        problem = f'{path} is under {path}'
        if case == 'basemap':
            box.cfg.forbidden_root = str(box.root / 'unused-vault')
            box.cfg.basemap_roots = (box.stub_dir,)
            problem = f'{path} must be in an allowed read root'
        expected = f'run_region: refused input {case}: {problem}'
    assert run_record(box, doc) == 3
    assert capsys.readouterr().out == expected + '\n'
    assert box.calls() == [] and box.out_tree() == []


@pytest.mark.parametrize('code', [0, 3], ids=['C3: matching preview', 'C3: mismatch preview'])
def test_c3_dry_run_reports_exact_record_hash_and_every_verdict(box, capsys, monkeypatch, code):
    # C3: report the exact bytes (not reserialized JSON) and do not hide successes after a mismatch.
    water = pinned_file(box.root / 'water', b'water')
    census = pinned_file(box.root / 'census', b'census')
    detail = (f'MISMATCH ({box.root / "water"} expected sha256 {GEN}, got {water["sha256"]})' if code else 'ok')
    if code:
        water['sha256'] = GEN
    doc = record_doc(inputs={'water': water, 'census': census})
    raw = json.dumps(doc, indent=4).encode() + b'\n\n'
    file_digest = hashlib.file_digest
    def verify_before_printing(handle, algorithm):
        assert capsys.readouterr().out == ''
        return file_digest(handle, algorithm)
    monkeypatch.setattr(hashlib, 'file_digest', verify_before_printing)
    assert run_record(box, raw, '--dry-run') == code
    lines = capsys.readouterr().out.splitlines()
    assert lines[:3] == [f'inputs from {box.stub_dir / "inputs.json"} (sha256 {hashlib.sha256(raw).hexdigest()})',
                         f'  water: {detail}', '  census: ok']
    if code:
        assert lines[3:] == []
    else:
        assert lines[3] == f'run_region dry run: region morro-bay, through select, out {box.out}'
        assert lines[-1] == 'dry run: a real run would start; nothing was run and nothing was written'
    assert box.calls() == [] and box.out_tree() == [] and not box.slots.exists()


@pytest.mark.parametrize('packet_code,expected', [
    pytest.param(0, ['READY morro-bay', f'  qa.json sha256: {SHOT_GEN}', '  land_leak_pct: 0',
                     f'APPROVED release morro-bay envelope={GEN}'], id='C1: print ready packet after envelope'),
    pytest.param(1, ['NOT READY morro-bay: qa.json does not match envelope',
                     'run_region: envelope written but R8 packet NOT READY: qa.json does not match envelope'],
                 id='C1: not-ready packet makes the run fail'),
    pytest.param(2, ['run_region: envelope written but R8 packet NOT READY: packet could not read the evidence'],
                 id='C1: packet failure relays stderr when no report was printed'),
    pytest.param(3, ['run_region: envelope written but R8 packet NOT READY: r8_packet.py exit 3'],
                 id='C1: packet failure without a report makes the run fail'),
])
def test_chain_order_and_stage_arguments(box, capsys, packet_code, expected):
    # CI-ARTICLE-1: a wrong producer, a hash of transformed JSON, or confusing the two
    # generations would break the consumer handoff. Inspect the actual argv at the process boundary.
    # C1: a misplaced packet or a dropped stdout/exit status sends the wrong evidence to review.
    box.codes({'r8 packet': packet_code})
    assert box.run() == (0 if packet_code == 0 else 1)
    root = box.out / 'morro-bay'
    mosaic = root / 'mosaic/public'
    extras = {
        'select': ['--cache', RR.DEFAULT_NORM],
        'mosaic': ['--scope', 'public'], 'tiles': ['--scope', 'public'], 'zone': ['--scope', 'public', *ZONE_ARGS],
        'nearshore_vectors': ['--scope', 'public'],
        'package': ['--manifest', str(root / 'inventory/manifest.json'), '--upstream', 'tiles:public',
                    '--upstream', 'digests', '--upstream', 'zone:public', '--upstream', 'inventory',
                    '--upstream', 'contours'],
        'status': ['--json'], 'shots': ['--basemap', str(box.basemap)],
        'qa': ['--generation', GEN, '--release-sha256', hashlib.sha256(RELEASE).hexdigest(),
               '--elevation', str(mosaic / 'elevation.tif'), '--contributor', str(mosaic / 'contributor.tif'),
               '--upstream', 'mosaic:public', '--upstream', 'nearshore_vectors:public',
               '--shots', str(root / 'shots' / SHOT_GEN / 'shots.json')],
        'envelope': ['--generation', GEN],
    }
    stages = [[stage, '--region', 'morro-bay', '--out', str(box.out), *extras.get(stage, [])]
              for stage in STAGE_ORDER]
    assert box.calls() == [*stages, ['r8 packet', '--out', str(box.out), 'morro-bay']]
    out = capsys.readouterr().out.splitlines()
    assert out[out.index('run_region: morro-bay complete through envelope'):] == [
        'run_region: morro-bay complete through envelope', *expected]


@pytest.mark.parametrize('failure', [pytest.param('stub launch failure', id='C1: packet cannot start')])
def test_r8_packet_launch_failure(box, capsys, monkeypatch, failure):
    # A launch error must still distinguish the successful write from the failed readback.
    run = RR.subprocess.run

    def dispatch(command, **kwargs):
        if str(box.cfg.r8_packet_py) in command:
            assert command[:5] == ['nice', '-n', '19', 'ionice', '-c3']
            assert RR.lock_is_held(box.out, 'morro-bay')
            raise OSError(failure)
        return run(command, **kwargs)

    box.cfg.prefix = RR.Config().prefix
    monkeypatch.setattr(RR.subprocess, 'run', dispatch)
    assert box.run() == 1
    assert box.ran() == STAGE_ORDER
    assert capsys.readouterr().out.splitlines()[-2:] == [
        'run_region: morro-bay complete through envelope',
        f'run_region: envelope written but R8 packet NOT READY: cannot start the command: {failure}',
    ]


@pytest.mark.parametrize('through,stage_code,expected', [
    pytest.param('qa', 0, 0, id='C2: stopping before envelope skips packet'),
    pytest.param('envelope', 7, 7, id='C1: failed envelope skips packet'),
])
def test_r8_packet_skipped_without_successful_envelope(box, capsys, through, stage_code, expected):
    # A partial or failed chain must not print stale evidence from a previous run.
    box.codes({'envelope': stage_code})
    assert box.run(through=through) == expected
    assert box.ran() == STAGE_ORDER[:STAGE_ORDER.index(through) + 1]
    assert 'R8 packet' not in capsys.readouterr().out


@pytest.mark.parametrize('through,expected', [
    pytest.param('envelope', ['r8 packet: after envelope'], id='C2: envelope dry run previews packet'),
    pytest.param('qa', [], id='C2: earlier dry run does not preview packet'),
])
def test_r8_packet_dry_run(box, capsys, through, expected):
    # Dry-run must announce the planned read without executing the chain or packet.
    assert box.run('--dry-run', through=through) == 0
    assert [line for line in capsys.readouterr().out.splitlines() if line.startswith('r8 packet:')] == expected
    assert (box.calls(), box.out_tree(), box.slots.exists()) == ([], [], False)


def test_through_stops_after_that_stage(box):
    # Contract: --through is inclusive and does not require later inputs. Bug caught: an off-by-one slice.
    assert RR.main(['morro-bay', '--out', str(box.out), '--through', 'tiles'], box.cfg) == 0
    assert box.ran() == ['select', 'mosaic', 'tiles']


def test_exclude_source_goes_to_select_only(box):
    # Contract: --exclude-source (repeatable) reaches select and no other stage. Bug caught: the
    # option parsed but dropped, or leaked into mosaic/tiles/zone, which reject unknown flags.
    assert box.run('--exclude-source', 'src-a', '--exclude-source', 'src-b', through='zone') == 0
    for call in box.calls():
        stage, tail = call[0], call[5:]
        if stage == 'select':
            assert tail == ['--cache', RR.DEFAULT_NORM, '--exclude-source', 'src-a', '--exclude-source', 'src-b']
        else:
            assert '--exclude-source' not in tail


def test_provenance_reaches_select_only_as_an_absolute_path(box, monkeypatch):
    # Contract: --provenance names select's source-label file, fixed once against the start directory.
    # Bug caught: select falling back to a cwd-relative PROVENANCE-LABELS.json, so the same chain
    # silently depended on where it was started (a background unit has another working directory).
    monkeypatch.chdir(box.root)
    assert box.run('--provenance', 'labels/PROVENANCE-LABELS.json', through='tiles') == 0
    calls = box.calls()
    assert [call[0] for call in calls] == ['select', 'mosaic', 'tiles']
    assert calls[0][5:] == ['--cache', RR.DEFAULT_NORM, '--provenance', str(box.root / 'labels/PROVENANCE-LABELS.json')]
    assert all('--provenance' not in call for call in calls[1:])


def test_provenance_under_the_forbidden_root_is_refused_before_select(box, capsys):
    # Contract: the source-label file obeys the same read boundary as every other input.
    vault = box.root / 'vault'
    box.cfg.forbidden_root = str(vault)
    labels = vault / 'PROVENANCE-LABELS.json'
    assert box.run('--provenance', str(labels), through='select') == 3
    assert f'input-path: {labels} is under {vault}' in capsys.readouterr().out
    assert box.calls() == []


@pytest.mark.parametrize('good', [True, False], ids=['pinned provenance reaches select', 'wrong provenance bytes refused'])
def test_pinned_provenance_is_checked_then_forwarded(box, capsys, good):
    # Contract: an --inputs record can SHA-256 pin the source-label file; a changed file stops the run.
    pin = pinned_file(box.root / 'PROVENANCE-LABELS.json', b'{"labels": []}\n')
    if not good:
        (box.root / 'PROVENANCE-LABELS.json').write_bytes(b'{"labels": ["edited"]}\n')
    code = run_record(box, record_doc(inputs={'provenance': pin}))
    if good:
        assert code == 0
        assert box.calls() == [['select', '--region', 'morro-bay', '--out', str(box.out),
                                '--cache', RR.DEFAULT_NORM, '--provenance', pin['path']]]
    else:
        assert code == 3 and box.calls() == []
        assert capsys.readouterr().out.startswith(f'run_region: refused input provenance: {pin["path"]} expected sha256')


def test_scoped_stages_get_scope_config_and_zone_inputs_only(box):
    # Contract: select and the scoped stages get the same config, but no unrelated flags.
    assert box.run('--region-config', '/r/region.json', '--coarse-date', '2026-01-01', through='zone') == 0
    for call in box.calls():
        stage, tail = call[0], call[5:]
        if stage in ('mosaic', 'tiles'):
            assert tail == ['--scope', 'public', '--region-config', '/r/region.json']
        elif stage == 'zone':
            assert tail == ['--scope', 'public', '--region-config', '/r/region.json', *ZONE_ARGS,
                            '--coarse-date', '2026-01-01']
        else:
            assert tail == ['--cache', RR.DEFAULT_NORM, '--region-config', '/r/region.json']


@pytest.mark.parametrize('drop, through', [
    ('--coarse-source', 'zone'), ('--basemap', 'envelope'),
])
def test_chain_reaching_a_stage_without_its_inputs_is_a_usage_error_before_any_stage(box, drop, through):
    # Contract: missing stage inputs are caught before running the expensive earlier stages.
    flags = [*ZONE_ARGS, '--basemap', str(box.basemap)]
    args = [word for flag, value in zip(flags[::2], flags[1::2]) if flag != drop for word in (flag, value)]
    with pytest.raises(SystemExit) as stop:
        RR.main(['morro-bay', '--out', str(box.out), '--through', through, *args], box.cfg)
    assert stop.value.code == 2 and box.ran() == [] and box.out_tree() == []


@pytest.mark.parametrize('code, stages', [(0, ['census-bind', 'select']), (4, ['census-bind'])],
                         ids=['C1: bind precedes select', 'C1: bind refusal stops select'])
def test_c1_census_bind_first(box, capsys, code, stages):
    # C1: putting bind after select would let select use the old census even on refusal.
    box.codes({'census-bind': code})
    assert box.run('--census', 'census.json', '--census-sha256', GEN, through='select') == code
    common = ['--region', 'morro-bay', '--out', str(box.out)]
    assert box.calls() == [
        [stage, *common, *(['--from', os.path.join(os.getcwd(), 'census.json'), '--sha256', GEN]
                           if stage == 'census-bind' else ['--cache', RR.DEFAULT_NORM])]
        for stage in stages
    ]
    if code:
        assert capsys.readouterr().out.splitlines()[-1] == 'run_region: STOPPED at census-bind: exit 4'


@pytest.mark.parametrize('args', [('--census', 'census.json'), ('--census-sha256', GEN)],
                         ids=['C1: missing digest', 'C1: missing file'])
def test_c1_census_pair_required(box, capsys, args):
    # C1: an incomplete pair must neither launch an unpinned bind nor silently run select alone.
    with pytest.raises(SystemExit) as stop:
        box.run(*args, through='select')
    assert stop.value.code == 2 and box.calls() == [] and box.out_tree() == []
    assert capsys.readouterr().err.splitlines()[-1] == (
        'run_region.py: error: --census and --census-sha256 must be given together')


def test_c1_census_is_guarded_before_first_stage(box, capsys):
    # C1: the new path must not bypass the existing private-root guard.
    vault = box.root / 'vault'
    box.cfg.forbidden_root = str(vault)
    census = vault / 'census.json'
    assert box.run('--census', str(census), '--census-sha256', GEN, through='select') == 3
    assert box.calls() == [] and box.out_tree() == []
    assert capsys.readouterr().out == f'run_region: refused before census-bind: input-path: {census} is under {vault}\n'


def seed_zone_receipt(box, stage, files, *, held=False):
    # Use producer-shaped, hash-bound output rows but never run either GIS producer.
    region = receipts.Region(box.out, 'morro-bay')
    outputs = []
    for name, data in files.items():
        path = region.dir / 'fixture-products' / stage / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        outputs.append({'path': region.record(path), 'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data)})
    receipts.write_json_atomic(region.receipt_path(stage), {
        'schema': receipts.SCHEMA, 'region': region.id, 'stage': stage, 'scope': None,
        'status': 'held' if held else 'ok', 'held_reason': 'fixture held', 'generation': GEN,
        'attempt': 1, 'upstream': [], 'outputs': outputs,
    })


COARSE_FILES = {'coarse-3310.tif': b'synthetic coarse', 'coarse.json': b'{"family":"fixture-family"}'}
WATER_FILES = {'water.geojson': b'synthetic water'}


@pytest.mark.parametrize('options, zone_tail', [
    ([], ['--coarse-source', 'fixture-family', '--coarse', '{coarse}', '--water', '{water}']),
    (ZONE_ARGS[:2] + ZONE_ARGS[4:], ZONE_ARGS[:2] + ZONE_ARGS[4:] + ['--water', '{water}']),
    (ZONE_ARGS[2:4], ZONE_ARGS[2:4] + ['--coarse-source', 'fixture-family', '--coarse', '{coarse}']),
    (ZONE_ARGS[4:], ZONE_ARGS[4:] + ['--coarse', '{coarse}', '--water', '{water}']),
    (ZONE_ARGS, ZONE_ARGS),
], ids=['C2: both receipts', 'C2: explicit coarse wins', 'C2: explicit water wins',
        'C2: explicit source wins', 'C2: all explicit wins'])
def test_c2_zone_binds_only_omitted_options(box, capsys, options, zone_tail):
    # C2: guessed paths, dropping the family, or clobbering an explicit option break the exact zone argv.
    seed_zone_receipt(box, 'coarse', COARSE_FILES)
    seed_zone_receipt(box, 'water', WATER_FILES)
    args = ['morro-bay', '--out', str(box.out), '--through', 'zone', *options]
    before = box.out_tree()
    assert RR.main([*args, '--dry-run'], box.cfg) == 0
    assert 'a real run would start' in capsys.readouterr().out
    assert box.out_tree() == before and box.ran() == [] and not box.slots.exists()
    assert RR.main(args, box.cfg) == 0
    products = box.out / 'morro-bay' / 'fixture-products'
    paths = {'coarse': products / 'coarse/coarse-3310.tif', 'water': products / 'water/water.geojson'}
    assert box.ran() == ['select', 'mosaic', 'tiles', 'zone']
    assert box.calls()[-1] == ['zone', '--region', 'morro-bay', '--out', str(box.out), '--scope', 'public',
                              *(arg.format(**paths) for arg in zone_tail)]


@pytest.mark.parametrize('stage, state, reason', [
    ('coarse', 'missing', 'coarse is not done (missing: no receipt)'),
    ('water', 'missing', 'water is not done (missing: no receipt)'),
    ('coarse', 'held', 'coarse is not done (held: fixture held)'),
    ('water', 'held', 'water is not done (held: fixture held)'),
    ('water', 'changed', 'water is not done (unproved: output changed: fixture-products/water/water.geojson)'),
    ('water', 'unnamed', 'water receipt must name one water.geojson output'),
    ('coarse', 'no-family', 'coarse.json has no family'),
    ('water', 'forbidden', 'zone receipt output water.geojson is under {vault}'),
], ids=['C2: coarse missing', 'C2: water missing', 'C2: coarse held', 'C2: water held',
        'C2: water changed after receipt', 'C2: missing named output', 'C2: missing family', 'C2: forbidden output'])
def test_c2_zone_refuses_unusable_stage_inputs(box, capsys, monkeypatch, stage, state, reason):
    # C2: avoid an expensive tiles build that cannot reach zone. Dry and real preflights must agree.
    vault = box.out / 'morro-bay/fixture-products/water'
    for producer, files in [('coarse', COARSE_FILES), ('water', WATER_FILES)]:
        if producer != stage:
            seed_zone_receipt(box, producer, files)
        elif state != 'missing':
            if state == 'unnamed':
                files = {'water.json': b'{}'}
            elif state == 'no-family':
                files = {**files, 'coarse.json': b'{}'}
            seed_zone_receipt(box, stage, files, held=state == 'held')
    if state == 'changed':
        (vault / 'water.geojson').write_bytes(b'synthetic WATER')
    if state == 'forbidden':
        box.cfg.forbidden_root = str(vault)
        original = receipts.sha256_file

        def refuse_protected_read(path):
            assert not path.resolve().is_relative_to(vault), 'protected output was read'
            return original(path)

        monkeypatch.setattr(receipts, 'sha256_file', refuse_protected_read)
    args = ['morro-bay', '--out', str(box.out), '--through', 'zone']
    expected = reason.format(vault=vault)
    before = box.out_tree()
    assert RR.main([*args, '--dry-run'], box.cfg) == 0
    out = capsys.readouterr().out
    assert f'REFUSE zone inputs: {expected}' in out
    assert 'a real run would be refused now' in out
    assert RR.main(args, box.cfg) == 3
    assert capsys.readouterr().out == f'run_region: refused before select: zone inputs: {expected}\n'
    assert box.out_tree() == before and box.ran() == [] and not box.slots.exists()


def test_zone_rechecks_receipts_after_preflight(box, capsys, monkeypatch):
    seed_zone_receipt(box, 'coarse', COARSE_FILES)
    seed_zone_receipt(box, 'water', WATER_FILES)
    water = box.out / 'morro-bay/fixture-products/water/water.geojson'
    run = RR.subprocess.run

    def change_after_tiles(argv, **kwargs):
        result = run(argv, **kwargs)
        if argv[2] == 'tiles':
            water.write_bytes(b'changed after preflight')
        return result

    monkeypatch.setattr(RR.subprocess, 'run', change_after_tiles)
    assert RR.main(['morro-bay', '--out', str(box.out), '--through', 'zone'], box.cfg) == 3
    assert box.ran() == ['select', 'mosaic', 'tiles']
    assert 'refused before zone: water is not done (unproved: output changed:' in capsys.readouterr().out


def test_normalize_reports_separate_per_source_step(box, capsys):
    # CI-ARTICLE-1: the old runner attempted normalize once; an operator must instead get the split instruction.
    with pytest.raises(SystemExit) as stop:
        RR.main(['morro-bay', '--out', str(box.out), '--through', 'normalize'], box.cfg)
    assert stop.value.code == 2 and box.ran() == [] and box.out_tree() == []
    message = capsys.readouterr().err
    assert 'separate, guarded per-source step' in message and 'region.py normalize --source PATH' in message


def _vault_box(box, monkeypatch):
    """A box whose forbidden root is ``vault``, with the working directory inside it (the case
    where an empty $SC_RELIEF_NORM resolves to the vault itself)."""
    vault = box.root / 'vault'
    vault.mkdir()
    box.cfg.forbidden_root = str(vault)
    monkeypatch.chdir(vault)
    return vault


def _refused_norm_run(box, capsys, *args):
    assert box.run(*args, through='select') == 3
    assert box.ran() == [] and 'norm-root' in capsys.readouterr().out


def test_empty_norm_env_resolves_to_the_working_directory_and_is_guarded(box, monkeypatch, capsys):
    # Contract: the cache the guard checks is the one select really reads. select reads
    # $SC_RELIEF_NORM with os.environ.get(name, default), so an empty value is kept and Path('')
    # is the working directory. Bug caught (second review return): the runner turned the empty
    # value into "no cache", guarded nothing, and select then read from a vault cwd.
    vault = _vault_box(box, monkeypatch)
    monkeypatch.setenv('SC_RELIEF_NORM', '')
    _, args = RR.parse(['morro-bay', '--out', str(box.out), '--through', 'select'])
    assert args.norm == vault.resolve() and RR.stage_extras(args, box.out)['select'][-2:] == ['--cache', str(vault.resolve())]
    _refused_norm_run(box, capsys)


def test_default_cache_under_the_forbidden_root_is_refused(box, monkeypatch, capsys):
    # Contract: with --norm and $SC_RELIEF_NORM both absent, normalize's built-in default cache is
    # guarded like any other. Bug caught: the default was never checked, as no --cache was passed.
    box.cfg.forbidden_root = str(RR.DEFAULT_NORM)
    _refused_norm_run(box, capsys)


def test_environment_cache_under_the_forbidden_root_is_refused(box, monkeypatch, capsys):
    vault = _vault_box(box, monkeypatch)
    monkeypatch.setenv('SC_RELIEF_NORM', str(vault / 'cache'))
    _refused_norm_run(box, capsys)


def test_the_cache_select_receives_is_the_one_the_guard_checked(box, monkeypatch):
    # Contract: an option beats the environment, the environment beats the default, and the same
    # absolute path is both guarded and forwarded.
    monkeypatch.setenv('SC_RELIEF_NORM', '/env/cache')
    assert box.run(through='select') == 0
    assert box.calls()[-1][-2:] == ['--cache', '/env/cache']
    assert box.run('--norm', '/opt/cache', through='select') == 0
    assert box.calls()[-1][-2:] == ['--cache', '/opt/cache']


@pytest.mark.parametrize('stage, row', [
    ('package', {'state': 'unproved', 'reason': 'output changed'}),
    ('package', {'generation': '../escape'}),
    ('shots', {'state': 'stale', 'reason': 'upstream package changed'}),
    ('shots', {'generation': None}),
])
def test_status_must_attest_the_handoff_before_the_run_continues(box, capsys, stage, row):
    # CI-ARTICLE-1: exit 0 from the producer and status is not evidence of a current generation.
    # A stale package or invalid shots generation must stop even if the next CLI would accept an argv.
    box.codes({}, status={stage: row})
    assert box.run() == 3
    assert box.ran() == STAGE_ORDER[:STAGE_ORDER.index(stage) + 2]
    assert f'STOPPED at status for {stage}' in capsys.readouterr().out


def test_runs_under_nice_and_ionice_idle(box):
    # Contract: every stage command is prefixed `nice -n 19 ionice -c3` by default. Bug caught: a
    # default config that drops the load protection (tests blank the prefix to run a stub).
    command = RR.stage_command(RR.Config(python='py', region_py='region.py'), 'tiles', 'morro-bay', '/o')
    assert command == ['nice', '-n', '19', 'ionice', '-c3', 'py', 'region.py', 'tiles', '--region', 'morro-bay', '--out', '/o']


@pytest.mark.parametrize('stage, code', [('mosaic', 4), ('contours', 3)], ids=['failed', 'held-contours'])
def test_stops_at_first_failure_and_reports_stage_and_code(box, capsys, stage, code):
    # Contract: the first non-zero stage ends the run, is named with its code, and its code is the
    # exit status. Bug caught: continuing past a failed stage, or returning 0.
    box.codes({stage: code})
    assert box.run() == code
    assert box.ran() == STAGE_ORDER[:STAGE_ORDER.index(stage) + 1]
    assert 'package' not in box.ran()
    assert f'STOPPED at {stage}: exit {code}' in capsys.readouterr().out


def test_unknown_stage_is_not_available_and_stops(box, capsys):
    # Contract: region.py exit 2 (no module on main yet) is "not available", exit 2, run stops there.
    # Bug caught: treating a missing stage module as success and building on nothing.
    box.codes({'tiles': 2})
    assert box.run() == 2
    assert box.ran() == ['select', 'mosaic', 'tiles']
    assert 'STOPPED at tiles: not available' in capsys.readouterr().out


@pytest.mark.parametrize('bad', [['--through', 'publish'], ['--through', 'ENVELOPE']])
def test_unknown_through_stage_is_a_usage_error(box, bad):
    # Contract: only the ten known stages are accepted for --through (no upload/publish stage can be named).
    with pytest.raises(SystemExit) as stop:
        RR.main(['morro-bay', '--out', str(box.out), *bad], box.cfg)
    assert stop.value.code == 2 and box.ran() == []


@pytest.mark.parametrize('region', ['../escape', 'Morro', 'a/b', '', '-x'])
def test_bad_region_id_is_refused_before_any_path_is_built(box, region):
    # Contract: the region id is a receipts.REGION_ID token. Bug caught: `../x` making the lock
    # file land outside OUT.
    with pytest.raises(SystemExit) as stop:
        box.run(region=region)
    assert stop.value.code == 2 and box.ran() == [] and box.out_tree() == []


def test_out_must_exist(box, tmp_path):
    # Contract: the runner never creates OUT itself (it writes only inside it).
    with pytest.raises(SystemExit):
        RR.main(['morro-bay', '--out', str(tmp_path / 'nope'), '--through', 'select'], box.cfg)
    assert not (tmp_path / 'nope').exists()


def refuse_stop_file(box):
    box.local_stop.write_text('x')


def refuse_unitfeed_stop(box):
    box.unitfeed_stop.write_text('x')


def refuse_stop_unreadable(box):
    # A non-directory parent makes the stop path uncheckable (ENOTDIR), not absent.
    parent = box.root / 'broken-modes'
    parent.touch()
    box.cfg.stop_files = (parent / 'UNITFEED-STOP',)


def refuse_pressure(box):
    # The exact boundary refuses even if avg10, avg300 and the full row are all low.
    box.pressure_cpu.write_text('some avg10=0.00 avg60=25.00 avg300=0.00 total=1000\n'
                                'full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n')


def refuse_pressure_unreadable(box):
    box.pressure_cpu.unlink()
    box.pressure_cpu.mkdir()  # open for reading fails regardless of the test user's privileges


def refuse_pressure_unavailable(box):
    box.pressure_cpu.write_text('full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n')


def refuse_root_disk(box):
    box.free['/'] = 249_000_000_000  # decimal bytes; no dependency on the implementation's units


def refuse_backup_disk(box):
    box.free['/mnt/agentorange-backup'] = 399 * RR.GB


def refuse_backup_unreadable(box):
    def gone(path):
        if path != '/mnt/agentorange-backup':
            return box.free[path]
        raise FileNotFoundError(path)  # an unmounted backup drive must refuse, not pass
    box.cfg.free_bytes = gone


def refuse_backup_unmounted(box):
    # The mountpoint directory exists on the parent filesystem, which has plenty of free space.
    plain_dir = box.root / 'backup-mountpoint'
    plain_dir.mkdir()
    box.cfg.backup_path = str(plain_dir)
    box.cfg.is_mount = os.path.ismount  # the real default check
    box.free[str(plain_dir)] = 900 * RR.GB


def refuse_vault_out(box):
    box.cfg.forbidden_root = str(box.out)  # the OUT root itself is "under privatevault"


def refuse_vault_norm(box):
    box.cfg.forbidden_root = str(box.root / 'vault')
    (box.root / 'vault').mkdir()
    (box.root / 'vault' / 'norm').mkdir()
    box.norm = box.root / 'vault' / 'norm'


def refuse_vault_norm_symlink(box):
    box.cfg.forbidden_root = str(box.root / 'vault')
    (box.root / 'vault').mkdir()
    (box.root / 'link').symlink_to(box.root / 'vault')
    box.norm = box.root / 'link'


GUARDS = [
    ('LOCAL-STOP', refuse_stop_file, 'stop-file'),
    ('UNITFEED-STOP', refuse_unitfeed_stop, 'stop-file'),
    ('stop-unreadable', refuse_stop_unreadable, 'stop-file'),
    ('cpu-avg60-at-25', refuse_pressure, 'cpu-pressure'),
    ('cpu-unreadable', refuse_pressure_unreadable, 'cpu-pressure'),
    ('cpu-no-some-row', refuse_pressure_unavailable, 'cpu-pressure'),
    ('root-249-decimal-gb', refuse_root_disk, 'disk-root'),
    ('backup-disk', refuse_backup_disk, 'disk-backup'),
    ('backup-unreadable', refuse_backup_unreadable, 'disk-backup'),
    ('backup-unmounted', refuse_backup_unmounted, 'disk-backup'),
    ('vault-out', refuse_vault_out, 'out-root'),
    ('vault-norm', refuse_vault_norm, 'norm-root'),
    ('vault-norm-symlink', refuse_vault_norm_symlink, 'norm-root'),
]


@pytest.mark.parametrize('trip,guard', [(g[1], g[2]) for g in GUARDS], ids=[g[0] for g in GUARDS])
def test_each_guard_refuses_before_the_first_stage(box, capsys, trip, guard):
    # Contract: every guard alone refuses (exit 3) before stage one, names itself, runs nothing and
    # leaves no lock/dir behind. Bug caught: a guard dropped, inverted, or checked only after
    # `select` started. Mapgate bugs: using <= 25, the wrong PSI window/row, treating unavailable
    # pressure or an unreadable stop as clear, or admitting 249 decimal GB on root.
    box.norm = None
    trip(box)
    args = ['--norm', str(box.norm)] if box.norm else []
    assert box.run(*args) == 3
    assert box.ran() == []
    assert 'refused before select' in capsys.readouterr().out
    assert box.out_tree() == []
    names = [name for name, ok, _ in RR.check_guards(box.cfg, box.out, box.norm) if not ok]
    assert names == [guard]


STUB_LOADER = '''
import json


class PolicyError(ValueError):
    pass


def _unique(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise PolicyError(f"duplicate policy key: {key}")
        out[key] = value
    return out


def load_policy(path):
    # The shared tools/policy/policy.py checks that matter here: version, duplicate keys, required
    # sections, positive host_gates limits (the real loader also checks lanes, routes and patterns).
    try:
        p = json.loads(open(path, encoding="utf-8").read(), object_pairs_hook=_unique)
        if p["version"] != 1:
            raise PolicyError("unsupported policy version")
        for key in ("accounts", "lanes", "routes", "pin_reroutes", "priority", "bundle", "dispatcher",
                    "github_budget", "host_gates"):
            p[key]
        for value in p["host_gates"].values():
            if not isinstance(value, list) and (type(value) is not int or value <= 0):
                raise PolicyError("invalid policy limit: host_gates")
        return p
    except (OSError, KeyError, TypeError, ValueError, AttributeError) as exc:
        raise PolicyError(f"cannot load delivery policy: {exc}") from exc
'''


def write_host_policy(box, text, loader=True):
    # Next to the policy, as on the host: tools/policy/policy.yaml + tools/policy/policy.py.
    box.cfg.host_policy.write_text(text, encoding='utf-8')
    if loader:
        (box.cfg.host_policy.parent / 'policy.py').write_text(STUB_LOADER, encoding='utf-8')


def host_policy_doc(gb, cpu=25):
    return {'version': 1, 'accounts': {}, 'lanes': {}, 'routes': {}, 'pin_reroutes': {}, 'priority': [],
            'bundle': {}, 'dispatcher': {}, 'github_budget': {},
            'host_gates': {'mapgate_cpu_below_percent': cpu, 'root_free_at_least_gb': gb}}


def host_floor(gb, **changes):
    doc = host_policy_doc(gb)
    for key, value in changes.items():
        if value is None:
            del doc[key]
        else:
            doc[key] = value
    return json.dumps(doc)


def test_root_floor_follows_the_host_policy_mapgate_admits_on(box, capsys):
    # Contract: the root floor is the host policy's host_gates.root_free_at_least_gb (decimal GB), the
    # value mapgate starts runs on. Bug caught (12-11): the orchestrator set it to 225 under G's "get the
    # map working", mapgate printed START at 246 GB, and every build was still refused at a hard-coded 250.
    write_host_policy(box, host_floor(225))
    box.free['/'] = 246 * RR.GB
    assert box.run(through='select') == 0
    assert box.ran() == ['select']
    detail = dict((name, text) for name, _, text in RR.check_guards(box.cfg, box.out, None))['disk-root']
    assert detail == '246 GB free on / (floor 225 GB, host policy)'
    box.free['/'] = 224_999_999_999
    assert [n for n, ok, _ in RR.check_guards(box.cfg, box.out, None) if not ok] == ['disk-root']


def test_a_higher_host_policy_root_floor_also_holds(box):
    write_host_policy(box, host_floor(300))
    box.free['/'] = 299 * RR.GB
    assert [n for n, ok, _ in RR.check_guards(box.cfg, box.out, None) if not ok] == ['disk-root']


@pytest.mark.parametrize('rewrite,why', [
    (host_floor(250), 'host policy'),
    (host_floor(225, version=2), 'built-in; host policy not accepted: PolicyError: cannot load delivery policy: unsupported policy version'),
    (host_floor(225, lanes=None), "built-in; host policy not accepted: PolicyError: cannot load delivery policy: 'lanes'"),
], ids=['restored-250', 'unsupported-version', 'missing-section'])
def test_a_restored_or_invalid_host_policy_stops_a_running_build_before_its_next_stage(
        box, capsys, monkeypatch, rewrite, why):
    # Contract: the policy is read at every stage boundary, so its own restore (225 -> 250) reaches a
    # running build, and a rewrite the shared loader rejects (mapgate HOLDs on it) brings back the
    # built-in 250 GB floor instead of keeping or admitting the lower one. Bugs caught: reading the policy
    # once at start (or caching it in Config); Sol RETURN 1511c40e: a version-2 policy with root 225 that
    # mapgate refuses still admitted a running build at 246 GB.
    write_host_policy(box, host_floor(225))
    box.free['/'] = 246 * RR.GB
    calls = {'n': 0}
    real_check = RR.check_guards

    def check(cfg, out, norm, inputs=(), **kwargs):
        calls['n'] += 1
        if calls['n'] == 3:  # checks: start, before select, before mosaic
            write_host_policy(box, rewrite)
        return real_check(cfg, out, norm, inputs, **kwargs)

    monkeypatch.setattr(RR, 'check_guards', check)
    assert box.run() == 3
    assert box.ran() == ['select']
    out = capsys.readouterr().out
    assert 'refused before mosaic' in out
    assert f'246 GB free on / (floor 250 GB, {why})' in out


@pytest.mark.parametrize('text,loader,why', [
    (None, True, 'built-in'),
    (host_floor(199), True, "built-in; host policy value 199 ignored (whole GB >= 200 only)"),
    (host_floor('225'), True, "built-in; host policy not accepted: PolicyError: cannot load delivery policy: invalid policy limit: host_gates"),
    (host_floor(True), True, "built-in; host policy not accepted: PolicyError: cannot load delivery policy: invalid policy limit: host_gates"),
    (host_floor(225.5), True, "built-in; host policy not accepted: PolicyError: cannot load delivery policy: invalid policy limit: host_gates"),
    (host_floor(225, version=2), True, 'built-in; host policy not accepted: PolicyError: cannot load delivery policy: unsupported policy version'),
    (host_floor(225, accounts=None), True,
     "built-in; host policy not accepted: PolicyError: cannot load delivery policy: 'accounts'"),
    (host_floor(225)[:-1] + ', "version": 1}', True,
     'built-in; host policy not accepted: PolicyError: cannot load delivery policy: duplicate policy key: version'),
    (json.dumps(host_policy_doc(225, cpu=101)), True,
     'built-in; host policy not accepted: ValueError: invalid host_gates CPU percentage'),
    (json.dumps({**host_policy_doc(225), 'host_gates': {'root_free_at_least_gb': 225}}), True,
     "built-in; host policy not accepted: KeyError: 'mapgate_cpu_below_percent'"),
    (host_floor(225), False,
     'built-in; host policy not accepted: ImportError: shared policy loader policy.py not found next to the policy'),
    ('{"host_gates": ', True, 'built-in; host policy not accepted: PolicyError: cannot load delivery policy: '),
    ('[]', True, 'built-in; host policy not accepted: PolicyError: cannot load delivery policy: '),
], ids=['absent', 'below-min', 'string', 'bool', 'float', 'version-2', 'missing-section', 'duplicate-key',
        'cpu-out-of-range', 'cpu-missing', 'no-shared-loader', 'broken-json', 'not-object'])
def test_a_missing_or_unaccepted_host_policy_keeps_the_built_in_250_gb_floor(box, text, loader, why):
    # Contract: only a policy the shared delivery-policy loader accepts (as mapgate loads it), with a valid
    # CPU gate and a whole root floor >= 200 GB, replaces the 250 GB floor; anything else keeps it and says
    # why. Bugs caught: a typo, a quoted number or a truncated rewrite dropping the root floor; Sol RETURN
    # 1511c40e: an unsupported version, a missing section or a duplicate key that mapgate HOLDs on lowering it.
    if text is not None:
        write_host_policy(box, text, loader=loader)
    box.free['/'] = 249_000_000_000
    checks = {name: (ok, detail) for name, ok, detail in RR.check_guards(box.cfg, box.out, None)}
    ok, detail = checks['disk-root']
    assert not ok and detail.startswith(f'249 GB free on / (floor 250 GB, {why}')
    assert RR.root_floor(box.cfg)[0] == 250 * RR.GB
    box.cfg.host_policy = None
    assert RR.root_floor(box.cfg) == (250 * RR.GB, 'built-in')


def test_input_paths_under_the_vault_are_refused(box, capsys):
    # Contract: the private-vault guard also covers the zone/config input paths. Bug caught: a
    # public run reading --coarse straight off the vault.
    box.cfg.forbidden_root = str(box.root / 'vault')
    args = ['--coarse', str(box.root / 'vault' / 'c.tif'), '--water', '/in/w.geojson', '--coarse-source', 's']
    assert RR.main(['morro-bay', '--out', str(box.out), '--through', 'zone', *args], box.cfg) == 3
    assert box.ran() == [] and 'input-path' in capsys.readouterr().out


@pytest.mark.parametrize('kind', ['vault', 'outside-read-roots', 'missing'])
def test_basemap_preflight_refuses_unadmitted_files_before_any_stage(box, capsys, kind):
    # CI-ARTICLE-1: capture is an additional local reader. An allowed-looking alias must not
    # be able to point MB-08 at the private vault or outside the approved read roots.
    vault = box.root / 'vault'
    vault.mkdir()
    box.cfg.forbidden_root = str(vault)
    box.cfg.basemap_roots = (box.stub_dir,)
    target = {'vault': vault / 'base.pmtiles', 'outside-read-roots': box.basemap,
              'missing': box.stub_dir / 'missing.pmtiles'}[kind]
    if kind == 'vault':
        target.touch()
    alias = box.stub_dir / 'base.pmtiles'
    alias.symlink_to(target)
    assert box.run('--basemap', str(alias)) == 3
    assert box.ran() == [] and box.out_tree() == []
    assert ('input-path:' if kind == 'vault' else 'basemap:') in capsys.readouterr().out


@pytest.mark.parametrize('flag', ['--qa-support', '--qa-fine-proof'])
def test_qa_file_options_are_guarded_by_the_path_the_child_receives(box, monkeypatch, capsys, flag):
    # Retain #2887's alias regression for the optional QA inputs that still exist.
    vault = box.root / 'vault'
    (vault / 'sub').mkdir(parents=True)
    box.cfg.forbidden_root = str(vault)
    work = box.root / 'work'
    work.mkdir()
    (work / 'link').symlink_to(vault / 'sub')
    (work / '~').symlink_to(vault)
    monkeypatch.chdir(work)
    home = box.root / 'home'
    home.mkdir()
    option = [flag, 'z16'] if flag == '--qa-fine-proof' else [flag]
    monkeypatch.setenv('HOME', str(vault))
    for alias in ('link/../c.tif', '~/c.tif', str(vault / 'c.tif')):
        assert box.run(*option, alias, through='qa') == 3
        assert box.ran() == [] and 'input-path' in capsys.readouterr().out
    monkeypatch.setenv('HOME', str(home))
    for spelling, forwarded in (('~/c.tif', str(home / 'c.tif')), ('inputs/c.tif', str(work / 'inputs' / 'c.tif')),
                                ('inputs/../c.tif', str(work / 'inputs' / '..' / 'c.tif'))):
        box.stub_dir.joinpath('calls.jsonl').unlink(missing_ok=True)
        assert box.run(*option, spelling, through='qa') == 0
        assert forwarded in box.calls()[-1]


@pytest.mark.parametrize('spelling, forwarded', [('z16', '16'), ('Z17', '17'), ('16', '16'), ('17', '17')])
def test_qa_fine_proof_forwards_the_integer_zoom_qa_parses(box, spelling, forwarded):
    # Contract: QA parses int(zoom), so passing z16 through unchanged is a late usage error.
    assert box.run('--qa-fine-proof', spelling, '/in/fine.tif', through='qa') == 0
    child = box.calls()[-1]
    at = child.index('--fine-proof')
    assert child[at + 1:at + 3] == [forwarded, '/in/fine.tif']


@pytest.mark.parametrize('spelling', ['18', 'z15', 'sixteen', '016', ''])
def test_qa_fine_proof_rejects_other_zooms_before_anything_runs(box, spelling):
    with pytest.raises(SystemExit) as stop:
        box.run('--qa-fine-proof', spelling, '/in/fine.tif', through='qa')
    assert stop.value.code == 2 and box.ran() == []


def test_guards_pass_at_the_boundary_values(box):
    # Contract: some avg60 below 25 and exactly the decimal disk floors are allowed. Bug caught:
    # a different PSI window, rounding to 25 before comparing, or using binary GB / exclusive floors.
    box.pressure_cpu.write_text('some avg10=40.00 avg60=24.99 avg300=50.00 total=1000\n')
    box.free.update({'/': 250_000_000_000, '/mnt/agentorange-backup': 400_000_000_000})
    assert box.run(through='select') == 0


@pytest.mark.parametrize('trip', [refuse_stop_file, refuse_pressure, refuse_root_disk, refuse_backup_disk],
                         ids=['stop-file', 'cpu-pressure', 'root-disk', 'backup-disk'])
def test_guards_are_rechecked_before_every_stage(box, capsys, monkeypatch, trip):
    # Contract: a guard that trips while a stage runs stops the run before the next stage. Bug
    # caught: checking guards once at start (a 10-stage run would then ignore a later LOCAL-STOP).
    calls = {'n': 0}
    real_check = RR.check_guards

    def check(cfg, out, norm, inputs=(), **kwargs):
        calls['n'] += 1
        if calls['n'] == 3:  # checks: start, before select, before mosaic
            trip(box)
        return real_check(cfg, out, norm, inputs, **kwargs)

    monkeypatch.setattr(RR, 'check_guards', check)
    assert box.run() == 3
    assert box.ran() == ['select']
    assert 'refused before mosaic' in capsys.readouterr().out


def trip_pressure_before_mosaic(box, monkeypatch):
    calls = {'n': 0}
    real_check = RR.check_guards

    def check(cfg, out, norm, inputs=(), **kwargs):
        calls['n'] += 1
        if calls['n'] == 3:  # checks: start, before select, before mosaic
            refuse_pressure(box)
        return real_check(cfg, out, norm, inputs, **kwargs)

    monkeypatch.setattr(RR, 'check_guards', check)


def test_pressure_alone_after_a_stage_waits_and_the_run_continues(box, capsys, monkeypatch):
    # Contract: after the first stage, a readable CPU pressure that is the only refusal holds the
    # next stage until it clears; the run is not ended. Bug caught (AGE-3193, Crescent City and
    # Trinidad-Klamath fine envelopes 12-11): the sibling map jobs' own pressure ended runs that had
    # finished tiles or mosaic, rc 3, and they sat in the failed queue until a lane re-queued them.
    trip_pressure_before_mosaic(box, monkeypatch)
    box.on_sleep = lambda n: n == 2 and box.pressure_cpu.write_text('some avg10=1.00 avg60=1.00 avg300=1.00 total=1\n')
    assert box.run(through='tiles') == 0
    assert box.ran() == ['select', 'mosaic', 'tiles']
    assert box.sleeps == [60.0, 60.0]
    out = capsys.readouterr().out
    assert 'waiting before mosaic: cpu-pressure: some avg60 25%' in out
    assert 'cpu pressure cleared after 120 s; continuing with mosaic' in out


def test_pressure_wait_is_bounded(box, capsys, monkeypatch):
    # Contract: the wait ends after pressure_wait_s and the run is refused as before (exit 3).
    trip_pressure_before_mosaic(box, monkeypatch)
    box.cfg.pressure_wait_s = 300.0
    assert box.run() == 3
    assert box.ran() == ['select'] and box.sleeps == [60.0] * 5
    assert 'refused before mosaic (after waiting 300 s): cpu-pressure' in capsys.readouterr().out


def test_fine_night_needs_the_queue_parent_and_the_running_job_it_admitted(box):
    work = box.root / 'agent-work'
    dest = work / 'local-queue/running/age2585-fine-morro-bay-tiles.20261211T200000.json'
    dest.parent.mkdir(parents=True)
    argv = [str(work / 'tools/venv-pr816/bin/python'), 'scripts/relief/run_region.py', 'morro-bay',
            '--out', '/out/fine-morro-bay', '--through', 'tiles', '--shore-edge']
    end = int(RR.datetime.fromisoformat('2026-12-12T07:00:00-08:00').timestamp())
    job = dict(owner='AGE-2115', argv=argv, cwd=os.getcwd(), pid=456, fine_night=dict(cpu_below=40, until=end))
    dest.write_text(json.dumps(job))
    parent = box.proc / '456/cmdline'
    parent.parent.mkdir()
    command = ['python', '-B', str(work / 'bin/local_queue.py'), 'exec', str(dest), '--fine-night',
               'a' * 64, '40', str(end)]
    parent.write_bytes(('\0'.join(command) + '\0').encode())
    assert RR.fine_admission(box.cfg, work, 456, argv) == (40, end)
    assert RR.fine_admission(box.cfg, work, 123, argv) is None
    assert RR.fine_admission(box.cfg, work, 456, argv + ['--dry-run']) is None
    for change in [dict(pid=123), dict(cwd='/elsewhere'), dict(owner='AGE-1'), dict(fine_night=None)]:
        dest.write_text(json.dumps({**job, **change}))
        assert RR.fine_admission(box.cfg, work, 456, argv) is None
    dest.write_text(json.dumps(job))
    parent.write_bytes(('\0'.join(command[:5]) + '\0').encode())
    assert RR.fine_admission(box.cfg, work, 456, argv) is None


@pytest.mark.parametrize('admitted,clock,rc', [
    (True, '2026-12-12T06:59:59-08:00', 0),
    (False, '2026-12-12T06:59:59-08:00', RR.EXIT_REFUSED),
    (True, '2026-12-12T07:00:00-08:00', RR.EXIT_REFUSED),
])
def test_fine_pressure_through_the_real_runner(box, admitted, clock, rc):
    box.cfg.clock = lambda: RR.datetime.fromisoformat(clock)
    if admitted:
        box.cfg.fine_night = (40, int(RR.datetime.fromisoformat('2026-12-12T07:00:00-08:00').timestamp()))
    box.pressure_cpu.write_text('some avg60=30.00\n')
    assert box.run(through='tiles') == rc
    assert box.ran() == (['select', 'mosaic', 'tiles'] if rc == 0 else [])


def test_fine_night_only_changes_cpu_and_priority_until_seven(box):
    cfg = box.cfg
    cfg.prefix = RR.Config().prefix  # the stub box normally executes its test stages directly
    end = int(RR.datetime.fromisoformat('2026-12-12T07:00:00-08:00').timestamp())
    cfg.clock = lambda: RR.datetime.fromisoformat('2026-12-11T20:00:00-08:00')
    box.pressure_cpu.write_text('some avg60=39.99\n')

    def failed():
        return {name for name, ok, _ in RR.check_guards(cfg, box.out, None) if not ok}

    assert failed() == {'cpu-pressure'}
    cfg.fine_night = (40, end)
    assert not failed()
    assert RR.stage_command(cfg, 'tiles', 'morro-bay', box.out)[:3] == ['ionice', '-c3', cfg.python]
    box.pressure_cpu.write_text('some avg60=40.00\n')
    box.free['/'] = 250 * RR.GB - 1
    box.free['/mnt/agentorange-backup'] = 400 * RR.GB - 1
    box.local_stop.touch()
    assert failed() == {'cpu-pressure', 'disk-root', 'disk-backup', 'stop-file'}
    box.pressure_cpu.write_text('some avg60=30.00\n')
    for when in ['2026-12-11T19:59:59-08:00', '2026-12-12T07:00:00-08:00', '2026-12-12T20:00:00-08:00']:
        cfg.clock = lambda when=when: RR.datetime.fromisoformat(when)
        assert RR.stage_prefix(cfg) == ('nice', '-n', '19', 'ionice', '-c3')
        assert 'cpu-pressure' in failed()


def test_own_stop_file_ends_a_pressure_wait(box, monkeypatch):
    # Contract: a lane can still stop a waiting run with its own stop file (exit 6, not 3).
    trip_pressure_before_mosaic(box, monkeypatch)

    def stop(n):
        log = json.loads(next((box.out / 'morro-bay' / 'runs').glob('*.json')).read_text())
        Path(log['stop_file']).write_text('superseded')

    box.on_sleep = stop
    assert box.run() == 6
    assert box.ran() == ['select'] and box.sleeps == [60.0]


@pytest.mark.parametrize('second', [refuse_root_disk, refuse_pressure_unreadable], ids=['with-root-disk', 'unreadable'])
def test_pressure_with_another_refusal_or_unreadable_does_not_wait(box, capsys, monkeypatch, second):
    # Contract: only a readable pressure alone is waited out; any other refusal ends the run at once.
    calls = {'n': 0}
    real_check = RR.check_guards

    def check(cfg, out, norm, inputs=(), **kwargs):
        calls['n'] += 1
        if calls['n'] == 3:
            refuse_pressure(box)
            second(box)
        return real_check(cfg, out, norm, inputs, **kwargs)

    monkeypatch.setattr(RR, 'check_guards', check)
    assert box.run() == 3
    assert box.ran() == ['select'] and box.sleeps == []
    assert 'refused before mosaic: ' in capsys.readouterr().out


def test_stop_file_created_by_a_stage_stops_the_next_one(box):
    # Same contract with the real race: the stage itself (here the stub) is what creates LOCAL-STOP.
    box.codes({}, trip_after='package', trip_file=str(box.local_stop))
    assert box.run() == 3
    assert box.ran() == STAGE_ORDER[:STAGE_ORDER.index('package') + 1]


def test_second_run_of_the_same_region_is_refused_and_lock_is_released(box, capsys):
    # Contract: one run per region (lock in OUT/<id>/), freed when the run ends even by failure.
    # Bug caught: no lock, or a lock left behind that blocks the region forever.
    held = RR.acquire_lock(box.cfg, box.out, 'morro-bay')
    assert held is not None
    try:
        assert box.run() == 5
        assert 'already has a run' in capsys.readouterr().out
        assert box.ran() == []
        assert box.run(region='point-arena', through='select') == 0  # another region is free
    finally:
        os.close(held)
    box.codes({'select': 1})
    assert box.run(through='select') == 1  # failing run still releases the lock
    box.codes({})
    assert box.run(through='select') == 0
    assert (box.out / 'morro-bay' / RR.LOCK_NAME).is_file()


def test_region_directory_symlink_out_of_out_is_refused(box, capsys):
    # Contract: nothing is written outside OUT. Bug caught: OUT/<id> being a symlink so the lock
    # file (and region state) lands elsewhere.
    elsewhere = box.root / 'elsewhere'
    elsewhere.mkdir()
    (box.out / 'morro-bay').symlink_to(elsewhere)
    assert box.run() == 3
    assert list(elsewhere.iterdir()) == [] and box.ran() == []
    assert 'leaves' in capsys.readouterr().out


def test_seven_runs_already_on_the_box_refuse_an_eighth(box, capsys):
    # Contract: at most 7 run_region.py processes at once (the host's map-job limit, raised from 3
    # on 2026-12-08 and to 7 on 2026-12-09), this one included; wrappers and our own pid are not
    # counted. Bug caught: counting `timeout ... run_region.py` twice, or not at all; a stale cap
    # (3, then 5) that refused regions mapgate had already started.
    box.fake_process(424242, 'python3', 'scripts/relief/run_region.py', 'x')  # ourselves
    box.fake_process(101, 'python3', '/repo/scripts/relief/run_region.py', 'a')
    box.fake_process(102, 'timeout', '9h', 'python3', '/repo/scripts/relief/run_region.py', 'a')  # wrapper
    box.fake_process(103, 'grep', 'run_region.py')
    assert RR.other_runs(box.cfg) == [101]
    assert box.run(through='select') == 0  # one other run: this is the second
    box.fake_process(104, 'python3.14', 'run_region.py', 'b')
    assert box.run(through='select') == 0  # two other runs: this is the third
    box.fake_process(105, 'python3', 'run_region.py', 'c')
    assert box.run(through='select') == 0  # three other runs: this is the fourth
    box.fake_process(106, 'python3', 'run_region.py', 'd')
    assert box.run(through='select') == 0  # four other runs: this is the fifth
    box.fake_process(107, 'python3', 'run_region.py', 'e')
    assert box.run(through='select') == 0  # five other runs: this is the sixth
    box.fake_process(108, 'python3', 'run_region.py', 'f')
    assert box.run(through='select') == 0  # six other runs: this is the seventh
    box.fake_process(109, 'python3', 'run_region.py', 'g')
    assert box.run(through='select') == 5
    assert 'at most 7 at once' in capsys.readouterr().out
    assert box.ran() == ['select'] * 6  # only the earlier allowed runs


def test_interpreter_options_do_not_hide_a_run(box, capsys):
    # Contract: `python3 -u run_region.py` (and -X/-W options) counts as a run; `-c`, other scripts and
    # a bare mention of the name as an argument do not. Bug caught: reading only argv[1] as the script,
    # so two unbuffered runs were invisible and a third started.
    box.fake_process(101, 'python3', '-u', '/repo/scripts/relief/run_region.py', 'a')
    box.fake_process(102, 'python3.14', '-X', 'dev', '-W', 'ignore', 'run_region.py', 'b')
    box.fake_process(103, 'python3', '-c', 'x', 'run_region.py')
    box.fake_process(104, 'python3', 'other.py', 'run_region.py')
    box.fake_process(105, 'python3', '-m', 'pytest', 'run_region.py')
    box.fake_process(106, 'python3', '-u', 'run_region.py', 'c')
    box.fake_process(107, 'python3', '-W', 'error', 'run_region.py', 'd')
    box.fake_process(108, 'python3', '-X', 'utf8', '/repo/scripts/relief/run_region.py', 'e')
    box.fake_process(109, 'python3', '-u', '-X', 'utf8', 'run_region.py', 'f')
    box.fake_process(110, 'python3', '-W', 'ignore', '/repo/scripts/relief/run_region.py', 'g')
    assert RR.other_runs(box.cfg) == [101, 102, 106, 107, 108, 109, 110]
    assert box.run(through='select') == 5 and box.ran() == []
    assert 'at most 7 at once' in capsys.readouterr().out


@pytest.mark.parametrize('proc_change, expected, reason', [
    ('extra-run', 5, 'at most 7 at once'),
    ('unreadable-cmdline', 3, 'cannot establish how many runs'),
])
def test_process_count_is_rechecked_between_stages(box, monkeypatch, capsys, proc_change, expected, reason):
    # Contract: holding a slot does not substitute for checking legacy runners or a broken /proc
    # before the next stage. Bug caught: retaining the process-table check only at startup.
    for pid in (100, 101, 102, 103, 104, 105):  # six others: this run is the seventh, the last allowed
        box.fake_process(pid, 'python3', 'run_region.py', 'other')
    run = RR.subprocess.run

    def change_proc_after_stage(*args, **kwargs):
        result = run(*args, **kwargs)
        if proc_change == 'extra-run':
            box.fake_process(106, 'python3', 'run_region.py', 'eighth')
        else:
            cmdline = box.proc / '101' / 'cmdline'
            cmdline.unlink()
            cmdline.mkdir()
        return result

    monkeypatch.setattr(RR.subprocess, 'run', change_proc_after_stage)
    assert box.run(through='mosaic') == expected
    assert box.ran() == ['select']
    text = capsys.readouterr().out
    assert 'refused before mosaic:' in text and reason in text
    assert RR.slots_held(box.cfg) == 0


@pytest.mark.parametrize('unreadable', ['proc-missing', 'cmdline-unreadable'])
def test_unreadable_process_table_refuses_instead_of_counting_zero(box, capsys, unreadable):
    # Contract: when the other-run count cannot be established the run is refused (exit 3), not
    # started. Bug caught: `except OSError: return []`, which let a third run start whenever /proc
    # could not be read.
    if unreadable == 'proc-missing':
        box.cfg.proc_root = str(box.root / 'no-such-proc')
    else:
        (box.proc / '101').mkdir()
        (box.proc / '101' / 'cmdline').mkdir()  # reading it fails with something other than "gone"
    assert box.run(through='select') == 3
    assert box.ran() == [] and 'cannot establish how many runs' in capsys.readouterr().out
    assert box.run('--dry-run') == 0 and 'REFUSE run-cap: cannot establish' in capsys.readouterr().out


def test_run_cap_is_atomic_through_slot_locks(box, capsys):
    # Contract: the box-wide cap is a set of seven kernel locks, so it holds with nothing in /proc and
    # when starts are simultaneous (each start takes a distinct slot or is refused). Bug caught: a
    # count-then-start check that lets two racing runs both see one other run and both start.
    fds = [RR.acquire_slot(box.cfg) for _ in range(7)]
    try:
        assert None not in fds
        assert RR.acquire_slot(box.cfg) is None  # an eighth racer gets no slot
        assert RR.slots_held(box.cfg) == 7
        assert box.run(through='select') == 5 and box.ran() == []
        assert 'run slots' in capsys.readouterr().out
        assert box.run('--dry-run') == 0 and 'REFUSE run-cap' in capsys.readouterr().out
    finally:
        for fd in fds:
            if fd is not None:
                os.close(fd)
    assert box.run(through='select') == 0  # slots are free again (and a finished run frees its own)
    assert box.run(through='select') == 0
    assert RR.slots_held(box.cfg) == 0


@pytest.mark.parametrize('make', ['file', 'symlink'])
def test_unsafe_slot_directory_refuses(box, capsys, make):
    # Contract: a slot directory that is not a real private directory of ours cannot be trusted, so
    # the run is refused (3) rather than started uncapped. Bug caught: ignoring a slot-setup error.
    if make == 'file':
        box.slots.write_text('x')
    else:
        (box.root / 'elsewhere').mkdir()
        box.slots.symlink_to(box.root / 'elsewhere')
    assert box.run(through='select') == 3
    assert box.ran() == [] and 'cannot take a run slot' in capsys.readouterr().out


def stage_open_files(box):
    log = box.stub_dir / 'nofile.jsonl'
    return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []


def test_open_file_limit_is_raised_for_every_stage(box, capsys):
    # Contract: a run started with the systemd user-unit soft limit (1024) raises its soft limit to
    # 4096 before the first stage, so mosaic does not fail 'Too many open files' mid-run, and every
    # stage process inherits the raised limit. Uses the real limit of this process, restored after.
    # Bug caught: the run inherited 1024 from its unit and mosaic stopped half way (first Morro rehearsal).
    saved = RR.resource.getrlimit(RR.resource.RLIMIT_NOFILE)
    if saved[1] != RR.resource.RLIM_INFINITY and saved[1] < 4096:
        pytest.skip('hard open-file limit under 4096 on this host')
    box.cfg.get_open_files, box.cfg.set_open_files = RR._get_open_files, RR._set_open_files
    RR.resource.setrlimit(RR.resource.RLIMIT_NOFILE, (1024, saved[1]))
    try:
        assert box.run(through='mosaic') == 0
        assert [row[:2] for row in stage_open_files(box)] == [['select', 4096], ['mosaic', 4096]]
        assert 'open-file soft limit raised to 4096 for this run' in capsys.readouterr().out
    finally:
        RR.resource.setrlimit(RR.resource.RLIMIT_NOFILE, saved)


def test_open_file_limit_already_enough_is_left_alone(box):
    # Contract: a soft limit at or over 4096 (or unlimited) is never lowered or rewritten.
    for limits in ((8192, 8192), (RR.resource.RLIM_INFINITY, RR.resource.RLIM_INFINITY)):
        box.nofile = limits
        assert box.run(through='select') == 0
    assert box.nofile_sets == [] and box.ran() == ['select', 'select']


@pytest.mark.parametrize('case', ['hard-too-low', 'unreadable', 'raise-fails', 'raise-ignored'])
def test_open_file_limit_that_cannot_reach_4096_refuses(box, capsys, case):
    # Contract: when the soft limit cannot be made 4096 the run is refused (exit 3) before any lock,
    # slot, run log or stage, and the dry run says REFUSE open-files where the cause is visible up front.
    # Bug caught: starting a long chain that is bound to fail in mosaic, or trusting a raise that did not take.
    box.nofile = (1024, 1024 if case == 'hard-too-low' else 524288)
    if case == 'unreadable':
        def unreadable():
            raise OSError('no limits here')
        box.cfg.get_open_files = unreadable
    elif case == 'raise-fails':
        def refused(limits):
            raise ValueError('not allowed')
        box.cfg.set_open_files = refused
    elif case == 'raise-ignored':
        box.cfg.set_open_files = box.nofile_sets.append
    assert box.run(through='select') == 3
    text = capsys.readouterr().out
    assert 'open-file' in text and box.ran() == [] and box.out_tree() == [] and not box.slots.exists()
    assert box.run('--dry-run', through='select') == 0
    text = capsys.readouterr().out
    if case in ('hard-too-low', 'unreadable'):
        assert 'REFUSE open-files' in text and 'a real run would be refused now' in text
    else:  # the limit looks raisable; only the real raise can show that it did not take
        assert 'ok     open-files: soft 1024, hard 524288; a run raises the soft limit to 4096' in text
    assert box.ran() == [] and box.out_tree() == []


def test_c2_dry_run_prints_chain_and_guard_state_and_touches_nothing(box, capsys):
    """C2: Preview preserves commands and guards without starting a stage or taking a slot."""
    assert box.run('--dry-run', through='mosaic') == 0
    text = capsys.readouterr().out
    lines = [line for line in text.splitlines() if re.match(r'\s+\d+\. ', line)]
    assert [line.split()[3] for line in lines] == ['select', 'mosaic']  # '<n>. python region.py <stage>'
    assert '--scope public' in lines[1] and '--scope' not in lines[0]
    assert 'not run: tiles, zone, digests, inventory, contours, nearshore_vectors, package, shots, qa, envelope' in text
    for name in ('stop-file', 'cpu-pressure', 'disk-root', 'disk-backup', 'out-root', 'norm-root', 'region-lock', 'run-cap',
                 'open-files'):
        assert f'ok     {name}' in text
    assert text.splitlines()[-1] == 'dry run: a real run would start; nothing was run and nothing was written'
    assert box.ran() == [] and box.out_tree() == [] and not box.slots.exists()


PLAN_STAGES = ('select mosaic.public tiles.public zone.public digests inventory contours '
               'package shots qa envelope nearshore_vectors.public').split()


@pytest.mark.parametrize('saved', [
    pytest.param(False, id='C1: empty OUT rebuilds every stage'),
    pytest.param(True, id='C1: matching, stale and downstream receipts match the report'),
])
def test_c1_dry_run_rebuild_plan(box, capsys, saved):
    # A partial preview must neither omit stages with no receipt nor invent its own reuse rules.
    region = 'test-bay'
    expected = [f'{stage} rebuild (missing)' for stage in PLAN_STAGES]
    if saved:
        select_path = ROOT / 'src/skippercast/relief/select.py'
        current = receipts.stage_digest([(f'{name}.py', select_path.with_name(f'{name}.py'))
                                         for name in ('select', 'normalize_window', 'coarse_fill')])
        location = receipts.Region(box.out, region)
        location.stages_dir.mkdir(parents=True)
        for stage, scope, digest, params, upstream in (
            ('select', None, current, {}, []),
            ('tiles', 'public', '0' * 64, {'baked': '0' * 64},
             [{'stage': 'select', 'scope': None, 'generation': GEN}, {'stage': 'mosaic', 'scope': 'public', 'generation': GEN}]),
            ('digests', None, '0' * 64, {}, [{'stage': 'tiles', 'scope': 'public', 'generation': GEN}]),
        ):
            location.receipt_path(stage, scope).write_bytes(receipts.canonical(dict(
                schema=receipts.SCHEMA, region=region, stage=stage, scope=scope,
                status='ok', attempt=1, generation=GEN, code={'stage_digest': digest},
                params=params, upstream=upstream, outputs=[],
            )))
        expected[0] = 'select reuse (-)'
        expected[2] = 'tiles.public rebuild (code, style:baked, upstream:mosaic.public)'
        expected[4] = 'digests rebuild (code, upstream:tiles.public)'

    def snapshot():
        return {path: (path.stat().st_mtime_ns, path.read_bytes() if path.is_file() else None)
                for path in (box.root, *box.root.rglob('*'))}

    before = snapshot()
    assert box.run('--dry-run', region=region, through='mosaic') == 0
    out, err = capsys.readouterr()
    rows = [line.strip() for line in out.splitlines() if re.fullmatch(r'  \S+ (reuse|rebuild) \(.*\)', line)]
    assert (rows, err) == (expected, '')
    assert (snapshot(), box.calls()) == (before, [])  # C2: existing receipts, locks and slots unchanged
    assert report_cli.main(['--out', str(box.out), '--json', region]) == 0
    report, err = capsys.readouterr()
    stages = json.loads(report)['regions'][0]['stages']
    assert (rows, err) == ([f"{row['stage']} {row['action']} ({', '.join(row['reasons']) or '-'})"
                            for row in stages], '')


@pytest.mark.parametrize('there_after, select', [
    pytest.param('{"id":"test-bay","v":2}', 'select rebuild (input:region)', id='explicit old config changed'),
    pytest.param(None, 'select reuse (-)', id='explicit old config unchanged'),
])
def test_dry_run_plan_with_explicit_region_config_in_another_checkout(box, capsys, monkeypatch, there_after, select):
    """RETURN 9066b83f: select recorded producer/regions/<region>/region.json at hash A; the next run passes
    that same path with --region-config after it changed to B, while this checkout still has A. select.py
    reads B, so the plan must not say reuse."""
    from tests.unit.test_rebuild_plan_cli import fake_checkout

    region, rel = 'test-bay', 'regions/test-bay/region.json'
    recorded = fake_checkout(box.root / 'producer-old', '{"id":"test-bay"}', rel)
    fake_checkout(box.root / 'controller-new', '{"id":"test-bay"}', rel)
    monkeypatch.setattr(report_cli, 'CHECKOUT', box.root / 'controller-new')
    location = receipts.Region(box.out, region)
    location.stages_dir.mkdir(parents=True)
    location.receipt_path('select', None).write_bytes(receipts.canonical(dict(
        schema=receipts.SCHEMA, region=region, stage='select', scope=None, status='ok', attempt=1,
        generation=GEN, code={'stage_digest': report_cli._stage_digests()['select']}, params={},
        upstream=[], outputs=[], inputs=[{'path': str(recorded), 'role': 'region',
                                          'sha256': receipts.sha256_file(recorded)}])))
    if there_after is not None:
        recorded.write_text(there_after, encoding='utf-8')
    assert box.run('--dry-run', '--region-config', str(recorded), region=region, through='mosaic') == 0
    out, err = capsys.readouterr()
    rows = [line.strip() for line in out.splitlines() if re.fullmatch(r'  \S+ (reuse|rebuild) \(.*\)', line)]
    assert (rows[0], err, box.calls()) == (select, '', [])


def test_contour_set_dry_run_invalidates_only_contours_and_later_stages(box, capsys):
    region = 'morro-bay'
    location = receipts.Region(box.out, region)
    location.stages_dir.mkdir(parents=True)
    digests = report_cli._stage_digests()
    styles = report_cli.rebuild_plan.style_digests(region)
    args = RR.parse([region, *ZONE_ARGS])[1]
    links = RR.planned_links(region, box.out, RR.stage_extras(args, box.out))
    links.update(shots={'package'}, qa={'package', 'mosaic.public', 'nearshore_vectors.public', 'contours'},
                 envelope={'package', 'qa'})

    def seed(contour_set, vector_set=None):
        for key in PLAN_STAGES:
            stage, _, scope = key.partition('.')
            params = {'contours': styles['contours'], 'set': contour_set} if stage == 'contours' else {}
            if stage == 'nearshore_vectors' and vector_set is not None:
                params['set'] = vector_set
            upstream = [dict(stage=ref.partition('.')[0], scope=ref.partition('.')[2] or None, generation=GEN)
                        for ref in sorted(links.get(key, ()))]
            location.receipt_path(stage, scope or None).write_bytes(receipts.canonical(dict(
                schema=receipts.SCHEMA, region=region, stage=stage, scope=scope or None,
                status='ok', attempt=1, generation=GEN, code={'stage_digest': digests[key]},
                params=params, upstream=upstream, outputs=[],
            )))

    def preview(*flags):
        before = {path: path.read_bytes() for path in location.stages_dir.iterdir()}
        assert box.run('--dry-run', *flags, region=region) == 0
        result = capsys.readouterr()
        assert result.err == '' and not box.calls()
        assert {path: path.read_bytes() for path in location.stages_dir.iterdir()} == before
        rows = dict(re.findall(r'^  (\S+) (reuse|rebuild) \(.*\)$', result.out, re.M))
        assert set(rows) == set(PLAN_STAGES)
        return result.out, {key for key, action in rows.items() if action == 'rebuild'}

    changed = {'contours', 'nearshore_vectors.public', 'package', 'shots', 'qa', 'envelope'}
    seed('ft-v3')
    assert preview()[1] == set()
    text, rebuilds = preview('--contour-set', 'm-v1')
    assert rebuilds == changed
    assert re.search(r'\bregion\.py contours .* --set m-v1$', text, re.M)
    assert re.search(r'nearshore_vectors .* --scope public --contour-set m-v1$', text, re.M)
    # Dry run never writes receipts; represent a successful run before previewing the same set.
    seed('m-v1', 'm-v1')
    assert preview('--contour-set', 'm-v1')[1] == set()
    assert preview()[1] == changed


def test_c1_dry_run_without_out_keeps_plan_absent(box, capsys):
    """C1: The placeholder OUT is not a receipt directory."""
    assert RR.main(['test-bay', '--through', 'select', '--dry-run'], box.cfg) == 0
    out, err = capsys.readouterr()
    assert ([line for line in out.splitlines() if 'rebuild plan' in line], err) == ([], '')
    assert [line for line in out.splitlines() if 'REFUSE pipeline' in line] == [
        '  REFUSE pipeline inputs: a real run through select needs --out',
    ]


@pytest.mark.parametrize('forbidden, reason', [
    pytest.param(False, 'select.json: not a JSON object', id='C2: unreadable plan preserves stop refusal'),
    pytest.param(True, 'receipt directory is under the forbidden root', id='C2: protected receipts are not read'),
])
def test_c2_dry_run_with_unavailable_plan_still_shows_guards(box, capsys, forbidden, reason):
    # A parse failure cannot suppress the guards. A protected OUT must not be read at all.
    box.local_stop.touch()
    receipt = receipts.Region(box.out, 'test-bay').receipt_path('select')
    receipt.parent.mkdir(parents=True)
    receipt.write_text('[]')
    if forbidden:
        box.cfg.forbidden_root = str(box.out)
    before = box.out_tree()
    assert box.run('--dry-run', region='test-bay', through='select') == 0
    out, err = capsys.readouterr()
    assert [line for line in out.splitlines() if 'rebuild plan' in line or 'REFUSE stop-file' in line] == [
        f'rebuild plan unavailable: {reason}',
        f'  REFUSE stop-file: {box.local_stop} present',
    ]
    assert out.splitlines()[-1] == 'dry run: a real run would be refused now; nothing was run and nothing was written'
    assert (box.out_tree(), receipt.read_text(), box.calls(), box.slots.exists(), err) == (before, '[]', [], False, '')


def test_dry_run_null_upstream_preserves_guards(box, capsys):
    box.local_stop.touch()
    receipt = receipts.Region(box.out, 'test-bay').receipt_path('select')
    receipt.parent.mkdir(parents=True)
    receipt.write_text('{"upstream": null}')
    assert box.run('--dry-run', region='test-bay', through='select') == 0
    out = capsys.readouterr().out
    assert 'rebuild plan unavailable:' in out
    assert f'REFUSE stop-file: {box.local_stop} present' in out
    assert out.splitlines()[-1] == 'dry run: a real run would be refused now; nothing was run and nothing was written'


def test_dry_run_does_not_read_forbidden_receipt_symlink(box, capsys, monkeypatch):
    box.local_stop.touch()
    vault = box.root / 'vault'
    vault.mkdir()
    box.cfg.forbidden_root = str(vault)
    protected = vault / 'protected.json'
    protected.write_text('{"upstream": []}')
    receipt = receipts.Region(box.out, 'test-bay').receipt_path('select')
    receipt.parent.mkdir(parents=True)
    receipt.symlink_to(protected)
    original = receipts.read_receipt

    def refuse_protected_read(path):
        assert path.resolve() != protected, 'protected receipt was read'
        return original(path)

    monkeypatch.setattr(receipts, 'read_receipt', refuse_protected_read)
    assert box.run('--dry-run', region='test-bay', through='select') == 0
    out = capsys.readouterr().out
    assert 'rebuild plan unavailable:' in out
    assert f'REFUSE stop-file: {box.local_stop} present' in out
    assert out.splitlines()[-1] == 'dry run: a real run would be refused now; nothing was run and nothing was written'


@pytest.mark.parametrize('partial, census, input_lines', [
    ([], False, ['inputs for zone: --coarse (stage coarse), --water (stage water), --coarse-source (stage coarse)']),
    (ZONE_ARGS[:2], False, ['inputs for zone: --coarse (option), --water (stage water), --coarse-source (missing option)']),
    (ZONE_ARGS[2:4], True, ['inputs for census-bind: --census (option), --census-sha256 (option)',
                            'inputs for zone: --coarse (stage coarse), --water (option), --coarse-source (stage coarse)']),
    (ZONE_ARGS, False, ['inputs for zone: --coarse (option), --water (option), --coarse-source (option)']),
], ids=['C3: bare preview', 'C3: incomplete explicit coarse', 'C3: mixed sources with census', 'C3: explicit inputs'])
def test_c3_dry_run_without_through_previews_full_chain_only(box, capsys, partial, census, input_lines):
    # C3: a preview must not mistake verified receipt-backed inputs for missing options or launch a bind.
    seed_zone_receipt(box, 'coarse', COARSE_FILES)
    seed_zone_receipt(box, 'water', WATER_FILES)
    before = box.out_tree()
    args = ['morro-bay', '--out', str(box.out), *partial]
    if census:
        args += ['--census', '/in/census.json', '--census-sha256', GEN]
    assert RR.main([*args, '--dry-run'], box.cfg) == 0
    text = capsys.readouterr().out
    lines = [line for line in text.splitlines() if re.match(r'\s+\d+\. ', line)]
    assert [line.split()[3] for line in lines] == (['census-bind'] if census else []) + STAGE_ORDER
    package_command = lines[STAGE_ORDER.index('package') + int(census)]
    assert package_command.endswith('--upstream contours')
    assert re.search(r'tiles style: nearshore-v1\.0\.0; B=[0-9a-f]{64}', text)
    assert [line for line in text.splitlines() if line.startswith('inputs for ')] == input_lines
    assert ('REFUSE zone inputs' in text) == (partial == ZONE_ARGS[:2])
    assert 'REFUSE shots inputs' in text and 'a real run would be refused' in text
    assert '--generation <generation>' in text and '--release-sha256 <release-sha256>' in text
    with pytest.raises(SystemExit) as stop:
        RR.main(args, box.cfg)
    assert stop.value.code == 2  # real runs still require --through
    assert box.ran() == [] and box.out_tree() == before and not box.slots.exists()


def test_dry_run_reports_a_refusal_without_running(box, capsys):
    # Contract: the dry run shows which guard would refuse (and a held lock), still exit 0.
    box.local_stop.write_text('x')
    held = RR.acquire_lock(box.cfg, box.out, 'morro-bay')
    try:
        assert box.run('--dry-run') == 0
    finally:
        os.close(held)
    text = capsys.readouterr().out
    assert 'REFUSE stop-file' in text and 'REFUSE region-lock' in text
    assert 'a real run would be refused now' in text and box.ran() == []


def test_script_runs_as_a_command(box):
    # Contract: the file is runnable as `python3 run_region.py` (argparse wiring, __main__ guard).
    import subprocess
    done = subprocess.run([sys.executable, str(ROOT / 'scripts' / 'relief' / 'run_region.py'), 'morro-bay',
                           '--out', str(box.out), '--through', 'bogus'], capture_output=True, text=True)
    assert done.returncode == 2 and 'unknown stage' in done.stderr


def test_c2_dry_run_as_a_command_leaves_no_planner_bytecode(box):
    """C2: The direct command finds its sibling planner without caching its imports."""
    import subprocess
    cache = box.root / 'pycache'
    env = {**os.environ, 'PYTHONPYCACHEPREFIX': str(cache)}
    env.pop('PYTHONDONTWRITEBYTECODE', None)
    done = subprocess.run([sys.executable, str(ROOT / 'scripts/relief/run_region.py'), 'test-bay',
                           '--out', str(box.out), '--through', 'select', '--dry-run'],
                          cwd=box.root, env=env, capture_output=True, text=True)
    assert (done.returncode, done.stderr) == (0, '')
    assert [line for line in done.stdout.splitlines() if line.startswith('  select rebuild')] == [
        '  select rebuild (missing)',
    ]
    assert (list(cache.rglob('rebuild_plan.*.pyc')), list(cache.rglob('morro_stage_preview.*.pyc')),
            box.out_tree()) == ([], [], [])


@pytest.mark.parametrize('region', ['morro-bay', *PREVIEW.STAGE_REGIONS])
def test_terrain_only_region_packages_without_a_contour_style(box, capsys, region):
    # Contract: a terrain-only region publishes no contours, so package must not take the contours
    # receipt (package.style_from_receipts would then pin style.contours, and the terrain-only stage
    # overlay refuses that pointer). Contour regions keep the contour style. Bug caught: the chain
    # always passed --upstream contours, so no terrain-only release could be staged.
    assert RR.main([region, '--out', str(box.out), '--dry-run'], box.cfg) == 0
    package_line, = [line for line in capsys.readouterr().out.splitlines()
                     if re.match(r'\s+\d+\. ', line) and ' package --region ' in line]
    upstream = re.findall(r'--upstream (\S+)', package_line)
    terrain_only = region in PREVIEW.TERRAIN_ONLY_REGIONS
    assert upstream == ['tiles:public', 'digests', 'zone:public', 'inventory', *([] if terrain_only else ['contours'])]
    assert RR.terrain_only is PREVIEW.terrain_only  # one list: what is staged is what is packaged


def test_hypothetical_terrain_only_package_omits_contours(box, capsys, monkeypatch):
    region = 'santa-cruz-monterey-bay'
    monkeypatch.setattr(PREVIEW, 'ROOT', declare_stage_region(box.root / 'trusted', region, 'none'))
    assert RR.main([region, '--out', str(box.out), '--dry-run'], box.cfg) == 0
    package_line, = [line for line in capsys.readouterr().out.splitlines()
                     if re.match(r'\s+\d+\. ', line) and ' package --region ' in line]
    assert '--upstream inventory' in package_line and '--upstream contours' not in package_line


@pytest.mark.parametrize('region', ['monterey-point-sur', 'santa-cruz-monterey-bay'])
def test_package_as_a_command_follows_stage_region_kind(box, region):
    # Contract: the sibling import also works when run as `python3 run_region.py` (no package).
    import subprocess
    done = subprocess.run([sys.executable, str(ROOT / 'scripts/relief/run_region.py'), region,
                           '--out', str(box.out), '--dry-run'], cwd=box.root, capture_output=True, text=True)
    assert (done.returncode, done.stderr) == (0, '')
    package_line, = [line for line in done.stdout.splitlines()
                     if re.match(r'\s+\d+\. ', line) and ' package --region ' in line]
    assert '--upstream inventory' in package_line and '--upstream contours' in package_line
