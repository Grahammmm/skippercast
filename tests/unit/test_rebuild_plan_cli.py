"""Offline receipt fixtures for the cross-region rebuild CLI."""
from importlib import import_module
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

from scripts.relief import rebuild_plan as cli
from skippercast.relief import mosaic, package, receipts, render_config, tiles
from tests._support import ROOT
from tests.unit.test_relief_rebuild_plan import write_style_tree


# Spell out the full report rather than deriving the expectation from the CLI.
# Nearshore vectors are reported too, but do not count as a heavy rebuild.
KEYS = ('select', 'mosaic.public', 'tiles.public', 'zone.public', 'digests',
        'inventory', 'contours', 'package', 'shots', 'qa', 'envelope',
        'nearshore_vectors.public')
STAMP = '1' * 64


def record(out, region, key, digest, *, params=None, upstream=(), inputs=()):
    stage, _, scope = key.partition('.')
    path = receipts.Region(out, region).receipt_path(stage, scope or None)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(receipts.canonical(dict(
        schema=receipts.SCHEMA, region=region, stage=stage, scope=scope or None,
        status='ok', attempt=1, generation=STAMP, outputs=[],
        code={'stage_digest': digest}, params=params or {},
        inputs=[{'path': str(where), 'role': role, 'sha256': sha} for where, role, sha in inputs],
        upstream=[{'stage': name, 'scope': scope, 'generation': STAMP} for name, scope in upstream],
    )))


def row(key, *reasons):
    return {'stage': key, 'action': 'rebuild' if reasons else 'reuse', 'reasons': list(reasons)}


def report(blocks, heavy):
    return {'regions': [{'region': region, 'stages': stages} for region, stages in blocks],
            'summary': {'regions': len(blocks), 'rebuild_heavy': heavy}}


def invoke(out, *args):
    return subprocess.run([sys.executable, '-B', str(ROOT / 'scripts/relief/rebuild_plan.py'),
                           '--out', str(out), *args], capture_output=True, text=True, cwd=out.parent)


def snapshot(root):
    return {path: (path.stat().st_mtime_ns, path.read_bytes() if path.is_file() else None)
            for path in (root, *root.rglob('*'))}


@pytest.mark.parametrize('as_json', [pytest.param(False, id='C1: ordered text blocks and heavy count'),
                                    pytest.param(True, id='C1: one complete JSON document')])
def test_c1_cross_region_report(tmp_path, as_json):
    """C1: Keep caller order and scoped stages; count only mosaic/tiles needing work."""
    mosaic_digest = receipts.stage_digest(receipts.module_code_files(mosaic))
    tiles_digest = receipts.stage_digest(receipts.module_code_files(tiles))
    record(tmp_path, 'west-test', 'mosaic.public', mosaic_digest)
    record(tmp_path, 'west-test', 'tiles.private', tiles_digest)
    record(tmp_path, 'west-test', 'tiles.public', '0' * 64, params={'baked': '0' * 64})
    record(tmp_path, 'west-test', 'digests', '0' * 64, upstream=[('tiles', 'public')])
    before = snapshot(tmp_path)
    result = invoke(tmp_path, *(['--json'] if as_json else []), 'west-test', 'east-test')
    assert (result.returncode, result.stderr) == (0, '')
    if as_json:
        assert json.loads(result.stdout) == report([
            ('west-test', [row('select', 'missing'), row('mosaic.public'), row('tiles.private'),
                           row('tiles.public', 'code', 'style:baked'), row('zone.public', 'missing'),
                           row('digests', 'code', 'upstream:tiles.public'),
                           *(row(key, 'missing') for key in KEYS[5:])]),
            ('east-test', [row(key, 'missing') for key in KEYS]),
        ], 3)
    else:
        assert result.stdout == '\n'.join([
            'region west-test',
            '  select  rebuild  missing',
            '  mosaic.public  reuse  -',
            '  tiles.private  reuse  -',
            '  tiles.public  rebuild  code, style:baked',
            '  zone.public  rebuild  missing',
            '  digests  rebuild  code, upstream:tiles.public',
            *(f'  {key}  rebuild  missing' for key in KEYS[5:]),
            'region east-test',
            *(f'  {key}  rebuild  missing' for key in KEYS),
            'regions=2 rebuild_heavy=3', '',
        ])
    # C2: Catch region creation, locks, output materialization and receipt rewrites.
    assert snapshot(tmp_path) == before


def test_c1_style_is_resolved_per_region(tmp_path, monkeypatch, capsys):
    """C1: Using one region's style for the whole report misclassifies legacy tiles."""
    monkeypatch.setattr(render_config, '_config', lambda region: (
        {'style': render_config.LEGACY} if region == 'legacy-test' else None))
    _, modern = render_config.resolve_style('modern-test')
    assert modern is not None
    digest = receipts.stage_digest(receipts.module_code_files(tiles))
    for region in ('modern-test', 'legacy-test'):
        record(tmp_path, region, 'tiles.public', digest, params={'baked': modern.digest('baked')})
    assert cli.main(['--out', str(tmp_path), '--json', 'modern-test', 'legacy-test']) == 0
    output = capsys.readouterr()
    assert output.err == ''
    assert json.loads(output.out) == report([
        ('modern-test', [row(key, 'missing') if key != 'tiles.public' else row(key) for key in KEYS]),
        ('legacy-test', [row(key, 'missing') if key != 'tiles.public' else row(key, 'style:baked') for key in KEYS]),
    ], 3)


@pytest.mark.parametrize('stage', [
    pytest.param('select', marks=pytest.mark.gis, id='C1: select producer digest parity'),
    pytest.param('digests', id='C1: digests producer digest parity'),
    pytest.param('package', id='C1: package producer digest parity'),
    pytest.param('qa', id='C1: QA producer digest parity'),
    pytest.param('envelope', id='C1: envelope producer digest parity'),
])
def test_c1_legacy_producer_digest(tmp_path, monkeypatch, capsys, stage):
    """C1: Producer hashes must reuse, but a one-byte code edit must not."""
    producer = import_module(f'skippercast.relief.{stage}')
    out = tmp_path / 'out'
    out.mkdir()
    argv = ['--out', str(out), '--region', 'test-bay']
    if stage == 'select':
        argv += ['--cache', str(tmp_path / 'cache'), '--registry', str(tmp_path / 'registry.json'),
                 '--provenance', str(tmp_path / 'provenance.json'), '--region-config', str(tmp_path / 'region.json')]
    if stage == 'package':
        manifest = tmp_path / 'manifest.json'
        manifest.write_bytes(receipts.canonical(dict.fromkeys(package.METADATA) | {
            'region': 'test-bay', 'layer_paths': [package.ARCHIVE],
        }))
        argv += ['--manifest', str(manifest), '--upstream', 'tiles:public']
    if stage in ('qa', 'envelope'):
        argv += ['--generation', STAMP]
    if stage == 'qa':
        argv += ['--release-sha256', STAMP, '--upstream', 'mosaic:public',
                 '--elevation', str(tmp_path / 'e.tif'), '--contributor', str(tmp_path / 'c.tif'),
                 '--shots', str(tmp_path / 'shots.json')]

    # Capture the real producer's StageRun without executing its plan, build or writer.
    captured = []

    def capture(run):
        captured.append(run.code_digest)
        return receipts.Result(state='ok', stage=run.stage, scope=run.scope, generation=STAMP,
                               reason='fixture', receipt=run.region.receipt_path(run.stage, run.scope))

    with monkeypatch.context() as patch:
        patch.setattr(receipts, 'run_stage', capture)
        assert producer.main(argv) == 0
    capsys.readouterr()
    (digest,) = captured
    record(out, 'test-bay', stage, digest)

    # Compare the complete CLI document, not just internally computed hashes.
    def observe():
        assert cli.main(['--out', str(out), '--json', 'test-bay']) == 0
        output = capsys.readouterr()
        assert output.err == ''
        return json.loads(output.out)

    expected = [row(key) if key == stage else row(key, 'missing') for key in KEYS]
    assert observe() == report([('test-bay', expected)], 2)

    assert producer.__file__ is not None
    source = Path(producer.__file__)
    changed = tmp_path / 'relief' / source.name
    changed.parent.mkdir()
    if stage == 'qa':
        # Keep the other QA hash inputs byte-identical, including its relative contour contract.
        contract = tmp_path / 'platform/depth_contours.py'
        contract.parent.mkdir()
        contract.write_bytes((source.parent.parent / 'platform/depth_contours.py').read_bytes())
    original = source.read_bytes()
    changed.write_bytes(bytes([original[0] ^ 1]) + original[1:])
    monkeypatch.setattr(producer, '__file__', str(changed))
    if stage == 'select':
        monkeypatch.setattr(producer.__spec__, 'origin', str(changed))
    expected[KEYS.index(stage)] = row(stage, 'code')
    assert observe() == report([('test-bay', expected)], 2)


@pytest.mark.parametrize(('args', 'message'), [
    pytest.param(['test-bay'], 'the following arguments are required: --out', id='C3: no OUT option'),
    pytest.param(['--out', '.'], 'the following arguments are required: REGION', id='C3: no regions'),
    pytest.param(['--out', '.', '../away'], "invalid region id '../away'", id='C3: invalid region'),
])
def test_c3_usage_errors(args, message, monkeypatch, tmp_path, capsys):
    """C3: Bad invocations fail with argparse's exit code and no partial report."""
    monkeypatch.chdir(tmp_path)
    assert_error(args, message, capsys)


def assert_error(args, message, capsys):
    with pytest.raises(SystemExit) as error:
        cli.main(args)
    assert (type(error.value), error.value.code) == (SystemExit, 2)
    output = capsys.readouterr()
    assert (output.out, output.err.splitlines()[-1]) == ('', f'rebuild_plan.py: error: {message}')


@pytest.mark.parametrize(('kind', 'errno', 'reason'), [
    pytest.param('absent', 2, 'No such file or directory', id='C3: OUT does not exist'),
    pytest.param('file', 20, 'Not a directory', id='C3: OUT is not a directory'),
    pytest.param('denied', 13, 'Permission denied', id='C3: OUT cannot be listed'),
    pytest.param('stages', 13, 'Permission denied', id='C3: receipt directory cannot be listed'),
])
def test_c3_unreadable_out(tmp_path, monkeypatch, capsys, kind, errno, reason):
    """C3: Unreadable OUT must not be mistaken for an empty region."""
    out = tmp_path / 'out'
    unreadable = out
    if kind == 'file':
        out.touch()
    elif kind in ('denied', 'stages'):
        if kind == 'stages':
            unreadable = out / 'test-bay' / 'stages'
        unreadable.mkdir(parents=True)
        scandir = cli.os.scandir

        def denied(path):
            if path == unreadable:
                raise PermissionError(errno, reason, str(path))
            return scandir(path)

        monkeypatch.setattr(cli.os, 'scandir', denied)
    assert_error(['--out', str(out), 'test-bay'], f"[Errno {errno}] {reason}: '{unreadable}'", capsys)


def test_c3_unreadable_receipt_does_not_emit_partial_report(tmp_path, capsys):
    """C3: A later unreadable receipt does not leave an earlier region's report on stdout."""
    path = receipts.Region(tmp_path, 'bad-test').receipt_path('select')
    path.parent.mkdir(parents=True)
    path.write_bytes(b'[]')
    assert_error(['--out', str(tmp_path), 'empty-test', 'bad-test'],
                 'select.json: not a JSON object', capsys)


def test_c3_missing_installed_select(tmp_path, monkeypatch, capsys):
    """C3: Cannot report missing receipts as guesses when select's code cannot be located."""
    monkeypatch.setattr(cli, 'find_spec', lambda _: None)
    assert_error(['--out', str(tmp_path), 'test-bay'], 'select has no installed source file', capsys)


@pytest.mark.parametrize(('version', 'pins', 'affected'), [
    pytest.param('paint-v2', (), set(), id='C2: paint default keeps every region reusable'),
    pytest.param('baked-v2', ('west-test=base', 'mid-test=paint-v2'), {'east-test'},
                 id='C2: baked default with two scoped pins'),
    pytest.param(None, ('mid-test=baked-v2',), {'mid-test'}, id='C2: standalone pin targets one region'),
])
def test_cli_style_simulation(tmp_path, monkeypatch, capsys, version, pins, affected):
    """C2: The CLI must forward all overrides to the proper regions, in order."""
    _, base = write_style_tree(tmp_path)
    monkeypatch.setattr(cli.rebuild_plan, 'repo_root', lambda: tmp_path)
    monkeypatch.setattr(render_config, 'repo_root', lambda: tmp_path)
    out = tmp_path / 'out'
    current = cli._stage_digests()
    regions = ('west-test', 'east-test', 'mid-test')
    for region in regions:
        for key in KEYS:
            params = {'baked': base['baked']} if key == 'tiles.public' else None
            upstream = [('tiles', 'public')] if key == 'digests' else []
            record(out, region, key, current[key], params=params, upstream=upstream)
    args = ['--out', str(out), '--json', regions[0]]
    if version is not None:
        args.extend(['--style-default', version])
    for pin in pins:
        args.extend(['--style-pin', pin])
    before = snapshot(tmp_path)
    assert cli.main([*args, *regions[1:]]) == 0
    result = capsys.readouterr()
    assert result.err == ''
    reuse = [row(key) for key in KEYS]
    rebuild = [*reuse[:2], row('tiles.public', 'style:baked'), reuse[3],
               row('digests', 'upstream:tiles.public'), *reuse[5:]]
    assert json.loads(result.out) == report(
        [(region, rebuild if region in affected else reuse) for region in regions], len(affected)
    )
    assert snapshot(tmp_path) == before


@pytest.mark.parametrize(('args', 'message'), [
    pytest.param(['--style-pin', 'west-test'], '--style-pin requires REGION=VERSION',
                 id='C2: malformed pin'),
    pytest.param(['--style-pin', 'north-test=base'], '--style-pin region not in report: north-test',
                 id='C2: pin would be ignored'),
    pytest.param(['--style-pin', 'west-test=base', '--style-pin', 'west-test=paint-v2'],
                 'duplicate --style-pin for region: west-test', id='C2: conflicting pins'),
    pytest.param(['--style-default', 'unknown'], 'unavailable render style: unknown',
                 id='C3: unknown default exits clearly'),
    pytest.param(['--style-pin', 'east-test=retired'], 'unavailable render style: retired',
                 id='C3: retired pin exits without a partial report'),
])
def test_cli_style_proposal_errors(tmp_path, monkeypatch, capsys, args, message):
    """C2: Pin typos cannot silently succeed; C3: refusals use the CLI usage error."""
    write_style_tree(tmp_path)
    monkeypatch.setattr(cli.rebuild_plan, 'repo_root', lambda: tmp_path)
    monkeypatch.setattr(render_config, 'repo_root', lambda: tmp_path)
    assert_error(['--out', str(tmp_path), 'west-test', *args, 'east-test'], message, capsys)


# RMSC-40 data inputs. C1 (core reasons) lives in test_relief_rebuild_plan.py;
# these pin C2: the CLI hashes recorded inputs read-only and shows the reasons.
RECORDED_STAGES = ('select', 'mosaic.public', 'tiles.public', 'digests')
LINKS = {'select': (), 'mosaic.public': (('select', None),),
         'tiles.public': (('select', None), ('mosaic', 'public')), 'digests': (('tiles', 'public'),)}
REGION_FILE = 'inputs/region.json'


def region_rows(select=(), mosaic=(), tiles=(), digests=()):
    """Every KEYS row: the four recorded stages with given reasons, all others never built."""
    given = {'select': select, 'mosaic.public': mosaic, 'tiles.public': tiles, 'digests': digests}
    return [row(key, *given[key]) if key in given else row(key, 'missing') for key in KEYS]


def seed(tmp_path):
    """Three regions; west and east hashed the shared registry, north only the census."""
    data = tmp_path / 'data'
    data.mkdir()
    registry, census = data / 'registry.json', data / 'census.json'
    registry.write_text('{"rows":1}', encoding='utf-8')
    census.write_text('{"rows":2}', encoding='utf-8')
    current = cli._stage_digests()
    out = tmp_path / 'out'
    for region in ('west-test', 'east-test', 'north-test'):
        region_file = out / region / REGION_FILE
        region_file.parent.mkdir(parents=True)
        region_file.write_text(f'{{"region":"{region}"}}', encoding='utf-8')
        inputs = [(census, 'census', receipts.sha256_file(census))]
        if region != 'north-test':
            inputs = [(registry, 'registry', receipts.sha256_file(registry)),
                      (REGION_FILE, 'region', receipts.sha256_file(region_file))]
        for key in RECORDED_STAGES:
            record(out, region, key, current[key], upstream=LINKS[key],
                   inputs=inputs if key == 'select' else ())
    return out, registry, census


def run_json(out, capsys, *regions):
    assert cli.main(['--out', str(out), '--json', *regions]) == 0
    output = capsys.readouterr()
    assert output.err == ''
    return json.loads(output.out)


REGIONS = ('west-test', 'east-test', 'north-test')


def test_c2_unchanged_inputs_reuse_everything_recorded(tmp_path, capsys):
    """C2: Inputs that still hash as recorded must not rebuild anything (bug: always flag inputs)."""
    out, _, _ = seed(tmp_path)
    before = snapshot(tmp_path)
    assert run_json(out, capsys, *REGIONS) == report([(region, region_rows()) for region in REGIONS], 0)
    assert snapshot(tmp_path) == before


def test_c2_changed_registry_rebuilds_select_and_downstream_where_it_was_recorded(
        tmp_path, capsys, monkeypatch):
    """C2: Changed registry -> select and downstream in west and east only; north reuses; hashed once."""
    out, registry, _ = seed(tmp_path)
    registry.write_text('{"rows":3}', encoding='utf-8')
    before = snapshot(tmp_path)
    hashed = []
    sha256_file = receipts.sha256_file
    monkeypatch.setattr(receipts, 'sha256_file',
                        lambda path: hashed.append(Path(path)) or sha256_file(path))
    changed = region_rows(select=('input:registry',), mosaic=('upstream:select',),
                          tiles=('upstream:mosaic.public', 'upstream:select'),
                          digests=('upstream:tiles.public',))
    assert run_json(out, capsys, *REGIONS) == report(
        [('west-test', changed), ('east-test', changed), ('north-test', region_rows())], 4)
    assert hashed.count(registry.resolve()) == 1
    assert snapshot(tmp_path) == before


def test_c2_region_relative_input_is_resolved_inside_its_own_region(tmp_path, capsys):
    """C2: 'inputs/region.json' means that region's file; a bug resolves it against the cwd/out root."""
    out, _, _ = seed(tmp_path)
    (out / 'east-test' / REGION_FILE).write_text('{"region":"edited"}', encoding='utf-8')
    assert run_json(out, capsys, *REGIONS) == report([
        ('west-test', region_rows()),
        ('east-test', region_rows(select=('input:region',), mosaic=('upstream:select',),
                                  tiles=('upstream:mosaic.public', 'upstream:select'),
                                  digests=('upstream:tiles.public',))),
        ('north-test', region_rows()),
    ], 2)


def test_c2_missing_input_is_shown_in_text_beside_a_changed_one(tmp_path, capsys):
    """C2: A deleted input prints input-missing:<role> next to input:<role>, read-only."""
    out, registry, _ = seed(tmp_path)
    record(out, 'lost-test', 'select', cli._stage_digests()['select'], inputs=[
        (tmp_path / 'data/gone.json', 'registry', STAMP), (registry, 'census', STAMP)])
    before = snapshot(tmp_path)
    assert cli.main(['--out', str(out), 'lost-test']) == 0
    output = capsys.readouterr()
    assert output.err == ''
    assert output.out == '\n'.join([
        'region lost-test',
        '  select  rebuild  input-missing:registry, input:census',
        *(f'  {key}  rebuild  missing' for key in KEYS[1:]),
        'regions=1 rebuild_heavy=2', '',
    ])
    assert snapshot(tmp_path) == before


def test_c2_recorded_path_leaving_the_region_is_refused(tmp_path, capsys):
    """C2: A tampered receipt cannot make the CLI hash files outside its region; no partial report."""
    out, _, _ = seed(tmp_path)
    record(out, 'evil-test', 'select', cli._stage_digests()['select'],
           inputs=[('../escape.json', 'registry', STAMP)])
    assert_error(['--out', str(out), 'west-test', 'evil-test'],
                 "recorded path '../escape.json' leaves the region directory", capsys)


def test_c2_unreadable_input_is_an_error_not_a_missing_file(tmp_path, monkeypatch, capsys):
    """C2: A permission failure must not be reported as input-missing (it would hide the real cause)."""
    out, registry, _ = seed(tmp_path)
    sha256_file = receipts.sha256_file

    def denied(path):
        if Path(path) == registry.resolve():
            raise PermissionError(13, 'Permission denied', str(path))
        return sha256_file(path)

    monkeypatch.setattr(receipts, 'sha256_file', denied)
    assert_error(['--out', str(out), 'west-test'],
                 f"[Errno 13] Permission denied: '{registry.resolve()}'", capsys)


def test_c2_inaccessible_parent_is_an_error_not_a_missing_file(tmp_path, monkeypatch, capsys):
    """C2: An existing input behind a directory we cannot stat is an access error, not input-missing.

    Path.is_file() hides PermissionError as False, so a stat-denied input was reported as deleted.
    """
    out, registry, _ = seed(tmp_path)
    target = registry.resolve()
    os_stat = os.stat

    def denied(path, *args, **kwargs):
        if Path(path) == target:
            raise PermissionError(13, 'Permission denied', str(path))
        return os_stat(path, *args, **kwargs)

    monkeypatch.setattr(cli.os, 'stat', denied)
    # Python 3.14's Path.is_file() turns any OSError into False; emulate it on older Pythons too.
    is_file = Path.is_file
    monkeypatch.setattr(Path, 'is_file', lambda self: False if self == target else is_file(self))
    assert_error(['--out', str(out), 'west-test'],
                 f"[Errno 13] Permission denied: '{target}'", capsys)


def fake_checkout(root, registry, rel='catalog/sources.json'):
    """A directory the planner treats as a skippercast checkout, with one repository file at ``rel``."""
    (root / 'src/skippercast/relief').mkdir(parents=True)
    (root / '.git').write_text('gitdir: elsewhere\n', encoding='utf-8')
    (root / 'src/skippercast/relief/receipts.py').write_text('', encoding='utf-8')
    (root / rel).parent.mkdir(parents=True, exist_ok=True)
    (root / rel).write_text(registry, encoding='utf-8')
    return root / rel


@pytest.mark.parametrize('here_registry, there_after, reasons', [
    pytest.param('{"rows":2}', None, ('input:registry',), id='this checkout registry changed -> select rebuilds'),
    pytest.param('{"rows":1}', None, (), id='same registry content -> reuse'),
    pytest.param(None, None, (), id='no such file here -> recorded path kept'),
    # RETURN 9066b83f: the caller may pass the old checkout's path explicitly (run_region --region-config,
    # --provenance); when only that copy changed, the planner must not say reuse.
    pytest.param('{"rows":1}', '{"rows":3}', ('input:registry',),
                 id='recorded copy changed, this checkout unchanged -> rebuild'),
    pytest.param(None, '{"rows":3}', ('input:registry',), id='no file here, recorded copy changed -> rebuild'),
    pytest.param('{"rows":1}', 'gone', (), id='recorded copy removed, this checkout unchanged -> reuse'),
])
def test_c2_repository_input_recorded_in_another_checkout_is_read_from_this_one(
        tmp_path, capsys, monkeypatch, here_registry, there_after, reasons):
    """A receipt names the producer checkout's catalog/sources.json; the next run reads this checkout's
    by default, or the recorded path when the caller passes it explicitly.

    Bug (AGE-3459 Cambria, 12-14): the planner hashed the old checkout's unchanged copy and said
    select reuse, while the run from the new checkout reran select, mosaic and tiles.
    """
    recorded = fake_checkout(tmp_path / 'producer-old', '{"rows":1}')
    here = tmp_path / 'controller-new'
    if here_registry is None:
        fake_checkout(here, '{}').unlink()
    else:
        fake_checkout(here, here_registry)
    monkeypatch.setattr(cli, 'CHECKOUT', here)
    out = tmp_path / 'out'
    current = cli._stage_digests()
    for key in RECORDED_STAGES:
        record(out, 'west-test', key, current[key], upstream=LINKS[key], inputs=(
            [(recorded, 'registry', receipts.sha256_file(recorded))] if key == 'select' else ()))
    if there_after == 'gone':
        recorded.unlink()
    elif there_after is not None:
        recorded.write_text(there_after, encoding='utf-8')
    before = snapshot(tmp_path)
    rows = region_rows()
    if reasons:
        rows = region_rows(select=reasons, mosaic=('upstream:select',),
                           tiles=('upstream:mosaic.public', 'upstream:select'), digests=('upstream:tiles.public',))
    assert run_json(out, capsys, 'west-test') == report([('west-test', rows)], 2 if reasons else 0)
    assert snapshot(tmp_path) == before


@pytest.mark.parametrize('script, args', [
    pytest.param('rebuild_plan.py', ['--json', 'east-test'], id='planner hashes this checkout'),
    pytest.param('rebuild_scope_check.py', ['--help'], id='scope check imports this checkout'),
])
def test_cli_binds_this_checkout_before_another_install(tmp_path, script, args):
    """Catch a worktree CLI hashing another editable install's code (false 'code' rebuilds or reuses)."""
    decoy = tmp_path / 'other-install' / 'skippercast'
    decoy.mkdir(parents=True)
    (decoy / '__init__.py').write_text("raise SystemExit('decoy skippercast imported')\n", encoding='utf-8')
    out = tmp_path / 'receipts'
    out.mkdir()
    env = {**os.environ, 'PYTHONPATH': str(decoy.parent)}
    result = subprocess.run([sys.executable, '-B', str(ROOT / 'scripts/relief' / script),
                             *(['--out', str(out)] if script == 'rebuild_plan.py' else []), *args],
                            capture_output=True, text=True, cwd=tmp_path, env=env, timeout=20)
    assert 'decoy' not in result.stderr
    assert result.returncode == 0, result.stderr
    if script == 'rebuild_plan.py':
        assert json.loads(result.stdout) == report([('east-test', [row(key, 'missing') for key in KEYS])], 2)
