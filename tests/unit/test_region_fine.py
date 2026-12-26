"""Prepared fine submission: no real queue or raster work is used."""
import hashlib
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from scripts.relief import prepare_first_central_preview as first_preview, region_fine as fine
from skippercast.relief import survey_delivery
from tests._support import fake_shots_browser


def pin(path, data):
    path.write_bytes(data)
    return {'path': str(path), 'sha256': hashlib.sha256(data).hexdigest()}


@pytest.fixture
def prepared(tmp_path, monkeypatch):
    monkeypatch.setattr(fine, 'QUEUE_PYTHON', Path(sys.executable))
    monkeypatch.setattr(fine.rr.Config, 'basemap_roots', (tmp_path,))
    # Config's dataclass default is bound at definition; substitute a factory for this test.
    config = fine.Config
    node_modules = tmp_path / 'node_modules'
    for name in fine.rr.SHOTS_PACKAGES:
        (node_modules / name).mkdir(parents=True)
        (node_modules / name / 'package.json').write_text('{}')
    browsers = fake_shots_browser(node_modules, tmp_path / 'browsers')
    monkeypatch.setattr(fine, 'Config', lambda: config(basemap_roots=(tmp_path,), node_modules=node_modules,
                                                       browsers_path=browsers))
    monkeypatch.setattr(fine, 'SERVED_OUT', tmp_path / 'served')
    monkeypatch.setattr(fine, 'POINTERS', tmp_path / 'pointers')
    out = tmp_path / 'out'
    out.mkdir()
    source = pin(tmp_path / 'source.tif', b'source')
    norm = tmp_path / 'norm'
    twin = norm / source['sha256'] / ('a' * 64)
    twin.mkdir(parents=True)
    (twin / 'grid.tif').write_bytes(b'grid')
    (twin / 'sidecar.json').write_bytes(b'{}')
    census = {'summary': {'region': 'morro-bay'}, 'files': [
        {'family': 'coned_central', 'path': source['path'], 'sha256': source['sha256']}]}
    files = {n: pin(tmp_path / n, n.encode()) for n in ('provenance', 'coarse', 'water', 'basemap')}
    files['census'] = pin(tmp_path / 'census', json.dumps(census).encode())
    doc = {'schema': 'sc-run-inputs/1', 'region': 'morro-bay', 'inputs': files,
           'norm': str(norm), 'coarse_source': 'fixture', 'coarse_date': None}
    record = tmp_path / 'inputs.json'
    record.write_text(json.dumps(doc))
    return out, record, source, twin, doc


def test_missing_queue_interpreter_refuses(tmp_path, monkeypatch):
    monkeypatch.setattr(fine, 'QUEUE_PYTHON', tmp_path / 'missing-python')
    with pytest.raises(ValueError, match='queue interpreter missing'):
        fine.job_for('morro-bay', '/out', None)


def test_dry_run_prints_exact_job_and_order_without_writes(prepared, capsys):
    out, record, _, _, _ = prepared
    before = sorted(str(p) for p in out.rglob('*'))
    assert fine.main(['morro-bay', '--out', str(out), '--inputs', str(record), '--dry-run']) == 0
    text = capsys.readouterr().out
    jobs, remainder = json.JSONDecoder().raw_decode(text)
    _, args = fine.validate('morro-bay', str(out), str(record))
    args.node = str(fine.DEFAULT_NODE)
    assert jobs == [fine.job_for('morro-bay', str(out), args, stage)
                    for stage in ('tiles', 'contours', 'package', 'envelope')]
    assert 'census-bind -> select -> mosaic -> tiles -> zone' in text[remainder:]
    assert 'contours -> nearshore_vectors -> package -> status:package -> shots -> status:shots -> qa -> envelope' in text
    assert 'native queue jobs' in text and 'no handoff or release' in text
    # The receipt-based rebuild plan for OUT (empty here: every stage is missing) comes with the jobs.
    assert "rebuild plan (from receipts and this run's upstream links):\n  select rebuild (missing)" in text
    assert sorted(str(p) for p in out.rglob('*')) == before


@pytest.mark.parametrize('here_registry, select', [
    pytest.param('{"rows":2}', 'select rebuild (input:registry)', id='registry changed in this checkout'),
    pytest.param('{"rows":1}', 'select reuse (-)', id='same registry content'),
])
def test_dry_run_plan_reads_repository_inputs_from_this_checkout(prepared, tmp_path, monkeypatch, capsys,
                                                                 here_registry, select):
    """A select receipt written from an older producer checkout: the dry run's plan hashes this checkout's
    registry, which the queued run reads (Cambria 12-14: planned contours only, select/mosaic/tiles reran)."""
    from scripts.relief import rebuild_plan as plan_cli
    from skippercast.relief import receipts
    from tests.unit.test_rebuild_plan_cli import fake_checkout, record

    out, record_path, _, _, _ = prepared
    recorded = fake_checkout(tmp_path / 'producer-old', '{"rows":1}')
    monkeypatch.setattr(plan_cli, 'CHECKOUT', tmp_path / 'controller-new')
    fake_checkout(tmp_path / 'controller-new', here_registry)
    record(out, 'morro-bay', 'select', plan_cli._stage_digests()['select'],
           inputs=[(recorded, 'registry', receipts.sha256_file(recorded))])
    before = sorted(str(p) for p in out.rglob('*'))
    assert fine.main(['morro-bay', '--out', str(out), '--inputs', str(record_path), '--dry-run']) == 0
    text = capsys.readouterr().out
    assert f"rebuild plan (from receipts and this run's upstream links):\n  {select}\n" in text
    assert sorted(str(p) for p in out.rglob('*')) == before


def test_reuse_binds_a_different_mounted_sibling_in_every_phase(prepared, tmp_path, monkeypatch, capsys):
    cfg = fine.Config()
    cfg.backup_path = str(tmp_path)
    cfg.is_mount = lambda path: path == str(tmp_path)
    monkeypatch.setattr(fine, 'Config', lambda: cfg)
    parent = tmp_path / 'seafloor-data-2'
    out = parent / 'fine-new'
    before = parent / 'fine-old/morro-bay/stages/tiles.public.json'
    before.parent.mkdir(parents=True)
    digest = pin(before, b'sealed')['sha256']
    base = ['morro-bay', '--out', str(out), '--inputs', str(prepared[1]), '--fresh', '--dry-run']
    flags = ['--reuse-tiles', 'fine-old', digest]
    assert fine.main([*base, *flags]) == 3
    base.extend(['--contour-set', 'm-v1'])
    assert fine.main([*base, *flags]) == 0
    jobs, _ = json.JSONDecoder().raw_decode(capsys.readouterr().out)
    assert not out.exists()
    for phase, job in zip(fine.PHASES, jobs, strict=True):
        assert 'short' not in job
        _, args = fine.rr.parse(job['argv'][2:])
        assert args.through == phase
        fine.rr.validate_tile_reuse(cfg, args, out)
        extra = fine.rr.stage_extras(args, out)
        assert extra['tiles'][-3:] == flags
        assert '--reuse-tiles' not in extra['contours']
    for folder in ('todo', 'running', 'done', 'failed'):
        (tmp_path / folder).mkdir()
    with pytest.raises(ValueError, match='--fresh'):
        fine.advance(jobs, 'morro-bay', tmp_path)
    saved = tmp_path / 'done/age2585-fine-morro-bay-tiles.20261211T000000.json'
    saved.write_text(json.dumps({**jobs[0], 'rc': 0}))
    assert fine.main(base) == 0
    regular, _ = json.JSONDecoder().raw_decode(capsys.readouterr().out)
    with pytest.raises(ValueError, match='receipt'):
        fine.advance(regular, 'morro-bay', tmp_path)
    assert fine.advance(jobs, 'morro-bay', tmp_path) == 'QUEUED contours'
    (parent / 'fine-link').symlink_to(parent / 'fine-old')
    for value in ('fine-link', 'fine-new', '../fine-old', str(parent / 'fine-old')):
        assert fine.main([*base, '--reuse-tiles', value, digest]) == 3
    before.write_bytes(b'changed')
    assert fine.main([*base, *flags]) == 3
    assert not out.exists()


def test_metre_set_reaches_every_phase_and_is_part_of_receipt_identity(prepared, tmp_path, capsys):
    # A metre preview used to revert to feet when the envelope rebuilt its vectors.
    out, record, *_ = prepared
    argv = ['morro-bay', '--out', str(out), '--inputs', str(record), '--dry-run']
    assert fine.main(argv) == 0
    ordinary, _ = json.JSONDecoder().raw_decode(capsys.readouterr().out)
    assert all('--contour-set' not in job['argv'] for job in ordinary)
    assert ordinary[0]['short'] == {'est_min': 60, 'kind': 'trial'}
    assert fine.main([*argv, '--contour-set', 'm-v1']) == 0
    metre, _ = json.JSONDecoder().raw_decode(capsys.readouterr().out)
    for phase, job in zip(fine.PHASES, metre, strict=True):
        assert 'short' not in job
        assert job['argv'].count('--contour-set') == 1
        _, args = fine.rr.parse(job['argv'][2:])
        assert args.through == phase and args.shore_edge
        extra = fine.rr.stage_extras(args, out)
        assert fine.rr.selected_set(extra) == {'contour_set': 'm-v1'}
        assert extra['contours'][:2] == ['--set', 'm-v1']
        vector = extra['nearshore_vectors']
        assert vector[vector.index('--contour-set') + 1] == 'm-v1'
    queue = tmp_path / 'queue'
    for folder in ('todo', 'running', 'done', 'failed'):
        (queue / folder).mkdir(parents=True)
    receipt = queue / 'done/age2585-fine-morro-bay-tiles.20261211T000000.json'
    receipt.write_text(json.dumps({**metre[0], 'rc': 0}))
    with pytest.raises(ValueError, match='receipt'):
        fine.advance(ordinary, 'morro-bay', queue)
    assert not list((queue / 'todo').iterdir())
    assert fine.advance(metre, 'morro-bay', queue) == 'QUEUED contours'


@pytest.mark.parametrize('node', [None, '/custom/node'])
def test_node_is_pinned_only_in_envelope_job(prepared, capsys, node):
    out, record, _, _, _ = prepared
    argv = ['morro-bay', '--out', str(out), '--inputs', str(record), '--dry-run']
    if node:
        argv += ['--node', node]
    assert fine.main(argv) == 0
    jobs, _ = json.JSONDecoder().raw_decode(capsys.readouterr().out)
    assert all('--node' not in job['argv'] for job in jobs[:-1])
    assert jobs[-1]['argv'][-2:] == ['--node', node or str(fine.DEFAULT_NODE)]


@pytest.mark.parametrize('broken', ['source', 'pin', 'record-region', 'census-region', 'changed-record'])
def test_invalid_prepared_inputs_refuse(prepared, broken):
    out, record, source, twin, doc = prepared
    digest = hashlib.sha256(record.read_bytes()).hexdigest()
    if broken == 'source':
        __import__('pathlib').Path(source['path']).unlink()

    elif broken == 'pin':
        doc['inputs']['water']['sha256'] = '0' * 64
        record.write_text(json.dumps(doc))
    elif broken == 'record-region':
        doc['region'] = 'other'
        record.write_text(json.dumps(doc))
    elif broken == 'census-region':
        doc['inputs']['census'] = pin(record.parent / 'census', b'{"summary":{"region":"other"},"files":[]}')
        record.write_text(json.dumps(doc))
    elif broken == 'changed-record':
        record.write_text(record.read_text() + ' ')
    with pytest.raises((ValueError, SystemExit)):
        fine.validate('morro-bay', str(out), str(record), digest if broken == 'changed-record' else None)


def test_raw_census_source_without_sha_or_normalized_twin(prepared):
    out, record, source, twin, doc = prepared
    census = {'summary': {'region': 'morro-bay'}, 'files': [
        {'family': 'coned_central', 'path': source['path']}]}
    doc['inputs']['census'] = pin(record.parent / 'census', json.dumps(census).encode())
    record.write_text(json.dumps(doc))
    (twin / 'grid.tif').unlink()
    fine.validate('morro-bay', str(out), str(record))


def test_duplicate_concurrent_submissions_and_resume_after_completion(tmp_path, prepared):
    queue = tmp_path / 'queue'
    for name in ('todo', 'running', 'done', 'failed'):
        (queue / name).mkdir(parents=True)
    out, record, _, _, _ = prepared
    _, args = fine.validate('morro-bay', str(out), str(record))
    jobs = [fine.job_for('morro-bay', str(out), args, p) for p in fine.PHASES]
    def attempt():
        return fine.advance(jobs, 'morro-bay', queue).split()[0]
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(lambda _: attempt(), range(2))) == ['QUEUED', 'WAIT']
    path = queue / 'todo/age2585-fine-morro-bay-tiles.json'
    assert json.loads(path.read_text()) == jobs[0]
    running = queue / 'running/age2585-fine-morro-bay-tiles.20261209T000000.json'
    path.rename(running)
    assert attempt() == 'WAIT'
    receipt = json.loads(running.read_text())
    receipt['rc'] = 0
    running.write_text(json.dumps(receipt))
    running.rename(queue / 'done' / running.name)
    assert fine.advance(jobs, 'morro-bay', queue) == 'QUEUED contours'


def test_resume_from_an_earlier_producer_checkout_only_when_named(tmp_path, prepared):
    queue = tmp_path / 'queue'
    for name in ('todo', 'running', 'done', 'failed'):
        (queue / name).mkdir(parents=True)
    out, record, _, _, _ = prepared
    _, args = fine.validate('morro-bay', str(out), str(record))
    jobs = [fine.job_for('morro-bay', str(out), args, p) for p in fine.PHASES]
    old = '/checkouts/merged-old'
    for phase, job in zip(fine.PHASES[:2], jobs):
        receipt = dict(job, cwd=old, rc=0)
        (queue / f'done/age2585-fine-morro-bay-{phase}.20261210T000000.json').write_text(json.dumps(receipt))
    with pytest.raises(ValueError, match='tiles receipt does not match'):
        fine.advance(jobs, 'morro-bay', queue)
    with pytest.raises(ValueError, match='tiles receipt does not match'):
        fine.advance(jobs, 'morro-bay', queue, prior_cwds=('/checkouts/other',))
    assert fine.advance(jobs, 'morro-bay', queue, prior_cwds=(old,)) == 'QUEUED package'
    queued = json.loads((queue / 'todo/age2585-fine-morro-bay-package.json').read_text())
    assert queued == jobs[2] and queued['cwd'] == str(fine.ROOT)


def test_prior_checkout_still_needs_the_exact_argv(tmp_path, prepared):
    queue = tmp_path / 'queue'
    for name in ('todo', 'running', 'done', 'failed'):
        (queue / name).mkdir(parents=True)
    out, record, _, _, _ = prepared
    _, args = fine.validate('morro-bay', str(out), str(record))
    jobs = [fine.job_for('morro-bay', str(out), args, p) for p in fine.PHASES]
    receipt = dict(jobs[0], cwd='/checkouts/merged-old', rc=0, argv=jobs[0]['argv'] + ['--extra'])
    (queue / 'done/age2585-fine-morro-bay-tiles.20261210T000000.json').write_text(json.dumps(receipt))
    with pytest.raises(ValueError, match='tiles receipt does not match'):
        fine.advance(jobs, 'morro-bay', queue, prior_cwds=('/checkouts/merged-old',))
    assert not list((queue / 'todo').iterdir())


def test_prior_cwd_must_be_absolute(prepared, capsys):
    out, record, _, _, _ = prepared
    assert fine.main(['morro-bay', '--out', str(out), '--inputs', str(record),
                      '--prior-cwd', 'merged-old']) == 3
    assert '--prior-cwd must be an absolute path' in capsys.readouterr().err


def test_other_lanes_region_job_is_not_disturbed(tmp_path):
    queue = tmp_path / 'queue'
    for name in ('todo', 'running'):
        (queue / name).mkdir(parents=True)
    other = queue / 'todo/age2115-a-morro-bay-contours-r3.json'
    text = json.dumps({'owner': 'AGE-2115', 'cwd': '/',
                       'argv': ['/usr/bin/python3', 'scripts/relief/run_region.py', 'morro-bay',
                                '--through', 'contours']})
    other.write_text(text)
    with pytest.raises(ValueError, match='region job already pending'):
        fine.advance([], 'morro-bay', queue)
    assert other.read_text() == text
    assert sorted(path.name for path in (queue / 'todo').iterdir()) == [other.name]


def test_execute_option_is_not_available(prepared):
    out, record, _, _, _ = prepared
    with pytest.raises(SystemExit):
        fine.main(['--execute', 'morro-bay', '--out', str(out), '--inputs', str(record)])


def test_native_jobs_invoke_only_fixed_runner(prepared):
    out, record, _, _, _ = prepared
    _, args = fine.validate('morro-bay', str(out), str(record))
    for phase in fine.PHASES:
        job = fine.job_for('morro-bay', str(out), args, phase)
        assert job['argv'][:5] == [str(fine.QUEUE_PYTHON), 'scripts/relief/run_region.py',
                                   'morro-bay', '--out', str(out)]
        assert job['argv'][5:7] == ['--through', phase]
        assert job['cwd'] == str(fine.ROOT)


def test_every_phase_gives_tiles_the_pinned_shore_water(prepared):
    out, record, _, _, doc = prepared
    _, args = fine.validate('morro-bay', str(out), str(record))
    water = doc['inputs']['water']['path']
    for phase in fine.PHASES:
        argv = fine.job_for('morro-bay', str(out), args, phase)['argv']
        assert argv.count('--shore-edge') == 1
        _, runner_args = fine.rr.parse(argv[2:])
        assert runner_args.shore_edge and runner_args.water == water
        assert fine.stage_extras(runner_args, out)['tiles'][-2:] == ['--water', water]


def test_qa_support_reaches_native_envelope_qa(prepared):
    out, record, _, _, doc = prepared
    support = pin(record.parent / 'support.tif', b'support')
    doc['inputs']['qa_support'] = support
    record.write_text(json.dumps(doc))
    _, args = fine.validate('morro-bay', str(out), str(record))
    envelope = fine.job_for('morro-bay', str(out), args, 'envelope')
    assert envelope['argv'][-2:] == ['--qa-support', support['path']]
    _, runner_args = fine.rr.parse(envelope['argv'][2:])
    assert fine.stage_extras(runner_args, out)['qa'] == fine.stage_extras(args, out)['qa']
    assert ['--support', support['path']] == fine.stage_extras(runner_args, out)['qa'][-2:]


def test_changed_pinned_input_refuses_before_advancing(prepared, tmp_path, monkeypatch):
    out, record, _, _, doc = prepared
    queue = tmp_path / 'queue'
    for name in ('todo', 'running', 'done', 'failed'):
        (queue / name).mkdir(parents=True)
    monkeypatch.setattr(fine, 'QUEUE', queue)
    Path(doc['inputs']['water']['path']).write_bytes(b'changed')
    assert fine.main(['morro-bay', '--out', str(out), '--inputs', str(record)]) == 3
    assert not list((queue / 'todo').iterdir())


def test_terrain_only_package_refuses(prepared, monkeypatch, capsys):
    out, record, _, _, _ = prepared
    monkeypatch.setattr(fine.rr, 'terrain_only', lambda region: True)
    monkeypatch.setattr(fine, 'advance', lambda *args: pytest.fail('unexpected enqueue'))
    assert fine.main(['morro-bay', '--out', str(out), '--inputs', str(record)]) == 3
    assert 'terrain-only package does not bind the contour output' in capsys.readouterr().err


def stage_receipt(stage, gen, upstream=(), exclude=None):
    params = {'scope': 'region'} if exclude is None else {'scope': 'region', 'exclude_sources': exclude}
    return {'stage': stage, 'generation': gen, 'status': 'ok', 'params': params,
            'upstream': [{'stage': s, 'generation': g} for s, g in upstream]}


def served_build(tmp_path, region, current_ex, prior_ex, served='current', root='served'):
    """Receipts as run_region keeps them: the newest attempt on top, earlier ones in generation_history.
    The pointer names the served package; only the select under that package decides the exclusions."""
    current, prior = 'c' * 64, 'b' * 64
    select = current if served == 'current' else prior
    stages = tmp_path / root / region / 'stages'
    stages.mkdir(parents=True)
    docs = {
        'select': {**stage_receipt('select', current, exclude=current_ex),
                   'generation_history': [stage_receipt('select', prior, exclude=prior_ex)]},
        'contours': stage_receipt('contours', 'd' * 64, [('select', select)]),
        # The newest package (a later, unserved attempt) sits on top; the served one is in history.
        'package': {**stage_receipt('package', 'f' * 64, [('contours', '0' * 64)]),
                    'generation_history': [stage_receipt('package', 'e' * 64, [('contours', 'd' * 64)])]},
    }
    for stage, doc in docs.items():
        (stages / f'{stage}.json').write_text(json.dumps(doc))
    pointers = tmp_path / 'pointers'
    pointers.mkdir(exist_ok=True)
    (pointers / f'{region}.json').write_text(json.dumps({'generation': 'e' * 64}))
    return stages


def dry_jobs(prepared, capsys, *extra):
    out, record, _, _, _ = prepared
    code = fine.main(['morro-bay', '--out', str(out), '--inputs', str(record), '--dry-run', *extra])
    captured = capsys.readouterr()
    return code, (json.JSONDecoder().raw_decode(captured.out)[0] if code == 0 else captured.err)


def test_served_exclusion_must_be_named(prepared, tmp_path, capsys):
    """Fort Bragg r1: a rebuild that silently dropped the served --exclude-source failed QA seams hours later.
    Its served select sits in history (with the exclusion) under a newer attempt that had none."""
    served_build(tmp_path, 'morro-bay', None, ['usace-ncmp-ca-8482'], served='prior')
    code, err = dry_jobs(prepared, capsys)
    assert code == 3
    assert 'excluded usace-ncmp-ca-8482; pass --exclude-source usace-ncmp-ca-8482' in err
    code, jobs = dry_jobs(prepared, capsys, '--exclude-source', 'usace-ncmp-ca-8482')
    assert code == 0
    for job in jobs:
        assert job['argv'].count('--exclude-source') == 1
        assert job['argv'][job['argv'].index('--exclude-source') + 1] == 'usace-ncmp-ca-8482'
        _, runner_args = fine.rr.parse(job['argv'][2:])
        assert ['--exclude-source', 'usace-ncmp-ca-8482'] == fine.stage_extras(runner_args, prepared[0])['select'][-2:]


def test_only_the_served_generation_decides(prepared, tmp_path, capsys):
    """An earlier attempt's exclusion in generation_history is not the served build's: the served select had none."""
    served_build(tmp_path, 'morro-bay', [], ['usace-ncmp-ca-8482'], served='current')
    code, jobs = dry_jobs(prepared, capsys)
    assert code == 0 and all('--exclude-source' not in job['argv'] for job in jobs)


def test_kept_served_exclusion_is_deliberate(prepared, tmp_path, capsys):
    served_build(tmp_path, 'morro-bay', ['usgs-coned-ca-9181'], None)
    code, jobs = dry_jobs(prepared, capsys, '--keep-source', 'usgs-coned-ca-9181')
    assert code == 0 and all('--exclude-source' not in job['argv'] for job in jobs)
    code, err = dry_jobs(prepared, capsys, '--keep-source', 'x', '--exclude-source', 'x',
                         '--keep-source', 'usgs-coned-ca-9181')
    assert code == 3 and 'both excluded and kept: x' in err


def test_served_build_elsewhere_needs_served_out(prepared, tmp_path, capsys):
    """Fort Bragg is served from relief-out-553b: the default root cannot establish it, so refuse and name the flag."""
    served_build(tmp_path, 'morro-bay', ['usace-ncmp-ca-8482'], None, root='served-553b')
    code, err = dry_jobs(prepared, capsys)
    assert code == 3 and 'cannot establish the served morro-bay select' in err and '--served-out' in err
    code, err = dry_jobs(prepared, capsys, '--served-out', str(tmp_path / 'served-553b'))
    assert code == 3 and 'excluded usace-ncmp-ca-8482' in err
    code, _ = dry_jobs(prepared, capsys, '--served-out', str(tmp_path / 'served-553b'),
                       '--exclude-source', 'usace-ncmp-ca-8482')
    assert code == 0


def test_unreadable_served_receipt_refuses(prepared, tmp_path, capsys):
    stages = served_build(tmp_path, 'morro-bay', None, None)
    (stages / 'select.json').write_text('{')
    code, err = dry_jobs(prepared, capsys)
    assert code == 3 and 'cannot read the stage receipt' in err


def survey_argv(job):
    argv = job['argv']
    return argv[argv.index('--survey') + 1] if '--survey' in argv else None


@pytest.mark.parametrize('keys, served', [(('survey_detail', 'survey_gap'), 'detail-and-gap'),
                                          (('survey_detail',), 'detail'), ((), None)])
def test_served_survey_layers_reach_package_and_envelope_only(prepared, tmp_path, capsys, keys, served):
    """Shelter Cove fine r1: a rebuild without --survey gave pointer_diff "survey_detail -> null", which
    would drop the served survey layer (as #4258 did for Fort Bragg). tiles/contours jobs stay unchanged."""
    served_build(tmp_path, 'morro-bay', None, None)
    pointer = tmp_path / 'pointers' / 'morro-bay.json'
    pointer.write_text(json.dumps({'generation': 'e' * 64, **{key: {'wire': {}} for key in keys}}))
    code, jobs = dry_jobs(prepared, capsys)
    assert code == 0
    assert [survey_argv(job) for job in jobs] == [None, None, served, served]
    out, record, _, _, _ = prepared
    _, args = fine.validate('morro-bay', str(out), str(record))
    args.node = str(fine.DEFAULT_NODE)
    assert jobs[:2] == [fine.job_for('morro-bay', str(out), args, phase) for phase in ('tiles', 'contours')]
    for job in jobs[2:]:
        _, runner_args = fine.rr.parse(job['argv'][2:])
        assert runner_args.survey == (served or 'none')


def test_named_survey_overrides_the_served_one(prepared, tmp_path, capsys):
    """A fine detail with no unsurveyed area ships no gap companion: --survey detail is a deliberate choice."""
    served_build(tmp_path, 'morro-bay', None, None)
    (tmp_path / 'pointers' / 'morro-bay.json').write_text(
        json.dumps({'generation': 'e' * 64, 'survey_detail': {'wire': {}}, 'survey_gap': {'wire': {}}}))
    code, jobs = dry_jobs(prepared, capsys, '--survey', 'detail')
    assert code == 0 and [survey_argv(job) for job in jobs] == [None, None, 'detail', 'detail']
    code, jobs = dry_jobs(prepared, capsys)
    assert code == 0 and survey_argv(jobs[-1]) == 'detail-and-gap'


def survey_detail(tiers):
    """A canonical survey detail with one feature per tier (a no-survey feature names no source)."""
    return survey_delivery._canonical({'type': 'FeatureCollection', 'features': [
        {'type': 'Feature', 'geometry': None,
         'properties': {'tier': tier, 'sources': [] if tier == 'none' else ['src']}} for tier in tiers]})


def built_zone(out, tiers, edit=False):
    """A receipted zone detail in OUT with one feature per tier."""
    detail = survey_detail(tiers)
    zone = out / 'morro-bay' / 'layers/public/zone/detail.geojson'
    zone.parent.mkdir(parents=True)
    zone.write_bytes(detail + (b' ' if edit else b''))
    stages = out / 'morro-bay' / 'stages'
    stages.mkdir()
    (stages / 'zone.public.json').write_text(json.dumps({
        'status': 'ok', 'stage': 'zone', 'scope': 'public', 'region': 'morro-bay', 'outputs': [
        {'path': 'layers/public/zone/detail.geojson', 'sha256': hashlib.sha256(detail).hexdigest(),
         'bytes': len(detail)}]}))


@pytest.mark.parametrize('tiers, survey', [(('estimated', 'none'), 'detail-and-gap'), (('estimated',), 'detail'),
                                           (None, 'detail-and-gap')])
def test_served_gap_is_kept_only_while_the_built_zone_has_unsurveyed_area(prepared, tmp_path, capsys, tiers, survey):
    """Humboldt fine package (AGE-2585 ef92bf20): the served pointer has a gap companion, but the fine zone detail
    has no tier-none area, so survey_gap refused at package. The default follows the built zone once it exists."""
    served_build(tmp_path, 'morro-bay', None, None)
    (tmp_path / 'pointers' / 'morro-bay.json').write_text(
        json.dumps({'generation': 'e' * 64, 'survey_detail': {'wire': {}}, 'survey_gap': {'wire': {}}}))
    if tiers is not None:
        built_zone(prepared[0], tiers)
    code, jobs = dry_jobs(prepared, capsys)
    assert code == 0 and [survey_argv(job) for job in jobs] == [None, None, survey, survey]


@pytest.mark.parametrize('tiers', [('estimated', 'none'), ('estimated',), ('none',)])
def test_default_survey_matches_the_release_contract(prepared, tmp_path, capsys, tiers):
    """#4293 RETURN: the default must only queue what release accepts. Dropping the served gap must pass
    no_survey_left; keeping it must let survey_gap build a companion; otherwise submission refuses up front."""
    served_build(tmp_path, 'morro-bay', None, None)
    (tmp_path / 'pointers' / 'morro-bay.json').write_text(
        json.dumps({'generation': 'e' * 64, 'survey_detail': {'wire': {}}, 'survey_gap': {'wire': {}}}))
    built_zone(prepared[0], tiers)
    detail = survey_detail(tiers)
    release = tmp_path / 'release'
    (release / survey_delivery.DECODED_PATH).parent.mkdir(parents=True)
    (release / survey_delivery.DECODED_PATH).write_bytes(detail)
    pins = {'decoded': {'sha256': hashlib.sha256(detail).hexdigest(), 'bytes': len(detail)}}

    def accepted(check, *args):
        try:
            check(*args)
        except ValueError:
            return False
        return True

    can_drop = accepted(first_preview.no_survey_left, release, pins)
    can_keep = accepted(survey_delivery.gap_document, detail)
    code, jobs = dry_jobs(prepared, capsys)
    if code == 0:
        assert (survey_argv(jobs[-1]) == 'detail' and can_drop) or (
            survey_argv(jobs[-1]) == 'detail-and-gap' and can_keep)
    else:
        assert code == 3 and 'all no-survey area' in jobs and not (can_drop or can_keep)


def test_zone_detail_changed_since_its_receipt_refuses(prepared, tmp_path, capsys):
    served_build(tmp_path, 'morro-bay', None, None)
    (tmp_path / 'pointers' / 'morro-bay.json').write_text(
        json.dumps({'generation': 'e' * 64, 'survey_detail': {'wire': {}}, 'survey_gap': {'wire': {}}}))
    built_zone(prepared[0], ('estimated',), edit=True)
    code, err = dry_jobs(prepared, capsys)
    assert code == 3 and 'changed since its receipt' in err


@pytest.mark.parametrize('change', [{'status': 'failed'}, {'outputs': []}, {'region': 'another'}])
def test_unproved_zone_cannot_remove_a_served_hatch(prepared, tmp_path, capsys, change):
    served_build(tmp_path, 'morro-bay', None, None)
    (tmp_path / 'pointers/morro-bay.json').write_text(
        json.dumps({'generation': 'e' * 64, 'survey_detail': {'wire': {}}, 'survey_gap': {'wire': {}}}))
    built_zone(prepared[0], ('estimated',))
    path = prepared[0] / 'morro-bay/stages/zone.public.json'
    path.write_text(json.dumps({**json.loads(path.read_text()), **change}))
    code, err = dry_jobs(prepared, capsys)
    assert code == 3 and 'zone receipt' in err


@pytest.mark.parametrize('tiers', [(), ('estimated', 'unknown'), (None,)])
def test_invalid_tiers_cannot_establish_no_gap(prepared, tiers):
    built_zone(prepared[0], tiers)
    with pytest.raises(ValueError, match='zone'):
        fine.built_zone_tiers('morro-bay', prepared[0])


def test_served_history_keyed_by_generation_carries_the_exact_exclusion(prepared, tmp_path, capsys):
    stages = served_build(tmp_path, 'morro-bay', None, ['original'], served='prior')
    for name in ('package', 'select'):
        path = stages / f'{name}.json'
        doc = json.loads(path.read_text())
        doc['generation_history'] = {item['generation']: item for item in doc['generation_history']}
        path.write_text(json.dumps(doc))
    code, err = dry_jobs(prepared, capsys)
    assert code == 3 and '--exclude-source original' in err
    code, jobs = dry_jobs(prepared, capsys, '--exclude-source', 'original')
    assert code == 0 and all('original' in job['argv'] for job in jobs)
    doc['generation_history']['b' * 64]['status'] = 'failed'
    path.write_text(json.dumps(doc))
    code, err = dry_jobs(prepared, capsys, '--exclude-source', 'original')
    assert code == 3 and 'cannot establish' in err


@pytest.mark.parametrize('state', ['ready', 'unmounted', 'root-low', 'backup-low', 'linked', 'outside', 'stale'])
def test_fresh_submission_creates_only_an_unused_mounted_root(prepared, tmp_path, monkeypatch, capsys, state):
    for name in ('todo', 'running', 'done', 'failed'):
        (tmp_path / name).mkdir()
    monkeypatch.setattr(fine, 'QUEUE', tmp_path)
    cfg = fine.Config()
    cfg.host_policy = None  # built-in root floor; the host policy case is tested below
    cfg.backup_path = str(tmp_path)
    cfg.is_mount = lambda p: p == str(tmp_path) and state != 'unmounted'
    cfg.free_bytes = lambda p: (cfg.root_floor - (state == 'root-low') if p == cfg.root_path
                                else cfg.backup_floor - (state == 'backup-low'))
    monkeypatch.setattr(fine, 'Config', lambda: cfg)
    parent = tmp_path / 'seafloor-data-2'
    parent.mkdir()
    out = (tmp_path if state == 'outside' else parent) / 'new'
    if state == 'linked':
        out.symlink_to(prepared[0], target_is_directory=True)
    argv = ['morro-bay', '--out', str(out), '--inputs', str(prepared[1]), '--fresh']
    failed = tmp_path / 'failed/age2585-fine-morro-bay-tiles.20261210T000000.json'
    failed.write_text(json.dumps({'argv': ['run_region.py', '--out', str(out if state == 'stale' else prepared[0])],
                                  'rc': -15}))
    todo = tmp_path / 'todo/age2585-fine-morro-bay-tiles.json'
    if state == 'ready':
        assert fine.main([*argv, '--dry-run']) == 0
        assert not out.exists() and not todo.exists()
        assert fine.main(argv) == 0
        assert out.is_dir() and not list(out.iterdir())
        assert fine.out_of(json.loads(todo.read_text())['argv']) == str(out)
        assert fine.main(argv) == 3  # never adopt an occupied root as fresh
    else:
        assert fine.main(argv) == 3
        assert not todo.exists() and (out.is_symlink() if state == 'linked' else not out.exists())
    assert failed.is_file()


@pytest.mark.parametrize('policy_gb, created', [(225, True), (250, False)])
def test_fresh_root_follows_the_host_policy_root_floor(prepared, tmp_path, monkeypatch, capsys, policy_gb, created):
    # Contract: --fresh creates its root on the same host floor run_region's disk-root guard and mapgate use
    # (tools/policy/policy.yaml host_gates.root_free_at_least_gb). Bug caught (AGE-3459 9d974da9, 12-11): the
    # orchestrator set the floor to 225 GB, run_region followed it (#4353), but --fresh still refused at a
    # hard-coded 250, so no fresh fine chain could start at 246 GB; and a restored 250 must hold it again.
    for name in ('todo', 'running', 'done', 'failed'):
        (tmp_path / name).mkdir()
    monkeypatch.setattr(fine, 'QUEUE', tmp_path)
    # run_region.root_floor (the shared-loader policy read) is tested in test_run_region; here: --fresh uses it.
    monkeypatch.setattr(fine.rr, 'root_floor', lambda cfg: (policy_gb * fine.rr.GB, 'host policy'))
    cfg = fine.Config()
    cfg.backup_path = str(tmp_path)
    cfg.is_mount = lambda p: p == str(tmp_path)
    cfg.free_bytes = lambda p: 246 * fine.rr.GB if p == cfg.root_path else cfg.backup_floor
    monkeypatch.setattr(fine, 'Config', lambda: cfg)
    (tmp_path / 'seafloor-data-2').mkdir()
    out = tmp_path / 'seafloor-data-2' / 'new'
    code = fine.main(['morro-bay', '--out', str(out), '--inputs', str(prepared[1]), '--fresh'])
    todo = tmp_path / 'todo/age2585-fine-morro-bay-tiles.json'
    assert (code, out.is_dir(), todo.exists()) == ((0, True, True) if created else (3, False, False))
    if not created:
        assert 'root floor 250 GB, host policy' in capsys.readouterr().err


def test_checkout_without_shots_packages_refuses_before_queueing(prepared, tmp_path, monkeypatch, capsys):
    """Crescent City fine (AGE-2585 e70a9ce2): a fresh producer worktree without node_modules ran tiles, contours
    and package, then the envelope job failed at shots. Submission now refuses before any phase is queued."""
    out, record, _, _, _ = prepared
    (tmp_path / 'node_modules' / 'esbuild' / 'package.json').unlink()
    queue = tmp_path / 'queue'
    for name in ('todo', 'running', 'done', 'failed'):
        (queue / name).mkdir(parents=True)
    monkeypatch.setattr(fine, 'QUEUE', queue)
    code, err = dry_jobs(prepared, capsys)
    assert code == 3 and 'shots-runtime' in err and 'esbuild' in err
    assert fine.main(['morro-bay', '--out', str(out), '--inputs', str(record)]) == 3
    assert 'shots-runtime' in capsys.readouterr().err and not any(p.is_file() for p in queue.rglob('*'))
