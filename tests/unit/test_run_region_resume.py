"""scripts/relief/run_region.py re-runs (Issue #3820): resume after a failure, "nothing to do" when nothing changed.

The fake region.py here runs every stage through the real ``skippercast.relief.receipts.run_stage``, so a
stage is a no-op exactly when its receipt is done. A step is ``unchanged`` only when the stage added no new attempt.
"""
import itertools
import json
import os
from datetime import datetime, timedelta, timezone

import pytest

from scripts.relief import run_region as RR
from tests._support import ROOT
from tests.unit.test_run_region import Box

START = datetime(2026, 11, 28, 3, 0, 0, tzinfo=timezone.utc)
RECEIPT_STUB = '''\
import json, os, sys
from pathlib import Path
from skippercast.relief import receipts  # this checkout's src/, through PYTHONPATH set by the fixture
here = Path(os.path.dirname(os.path.abspath(__file__)))
stage, args = sys.argv[1], sys.argv[2:]
with open(here / 'calls.jsonl', 'a') as log:
    log.write(json.dumps(sys.argv[1:]) + '\\n')
region = receipts.Region(args[args.index('--out') + 1], args[args.index('--region') + 1])
scope = args[args.index('--scope') + 1] if '--scope' in args else None
UP = {'select': [], 'mosaic': ['select'], 'tiles': ['mosaic:{scope}']}
source = here / f'input-{stage}.txt'


def plan(upstream):
    return receipts.Plan([receipts.Input(source, 'source')] if source.exists() else [])


def build(out_dir):
    if (here / f'fail-{stage}').exists():
        raise RuntimeError(f'{stage} failed on purpose')
    (out_dir / 'out.txt').write_text(source.read_text() if source.exists() else stage)


run = receipts.StageRun(region=region, stage=stage, scope=scope, build=build, code_digest='c' * 64,
                        upstream=[receipts.Ref.parse(text, scope) for text in UP[stage]], plan=plan)
result = receipts.run_stage(run)
print(result.line())
sys.exit(result.exit_code)
'''


@pytest.fixture
def box(tmp_path, monkeypatch):
    monkeypatch.delenv('SC_RELIEF_NORM', raising=False)
    monkeypatch.delenv('SC_RELIEF_OUT', raising=False)
    # The stub stage imports this checkout's receipts rules (subprocesses inherit the environment).
    monkeypatch.setenv('PYTHONPATH', os.pathsep.join([str(ROOT / 'src'), *filter(None, [os.environ.get('PYTHONPATH')])]))
    made = Box(tmp_path)
    (made.stub_dir / 'region.py').write_text(RECEIPT_STUB)
    ticks = itertools.count()
    made.cfg.clock = lambda: START + timedelta(minutes=next(ticks))  # one run log per run
    return made


def last_log(box):
    path = sorted((box.out / 'morro-bay' / RR.RUNS_DIR).glob('*.json'))[-1]
    return json.loads(path.read_text())


def states(doc):
    return [(s['step'], s['state']) for s in doc['steps']]


def test_second_run_with_nothing_changed_says_nothing_to_do(box, capsys):
    assert box.run(through='tiles') == 0
    first = last_log(box)
    assert states(first) == [('select', 'ok'), ('mosaic', 'ok'), ('tiles', 'ok')]
    assert first['reason'] is None
    assert capsys.readouterr().out.splitlines()[-1] == 'run_region: morro-bay complete through tiles'

    assert box.run(through='tiles') == 0
    second = last_log(box)
    assert states(second) == [('select', 'unchanged'), ('mosaic', 'unchanged'), ('tiles', 'unchanged')]
    assert (second['outcome'], second['exit'], second['reason']) == ('complete', 0, 'nothing to do')
    out = capsys.readouterr().out.splitlines()
    assert out[-1] == 'run_region: morro-bay complete through tiles: nothing to do, every stage unchanged'
    assert 'run_region: stage mosaic: exit 0 (' in '\n'.join(out) and ', unchanged' in '\n'.join(out)
    assert [line.split()[:2] for line in out if line.startswith('  ') and line.split()[0] in ('select', 'tiles')] == [
        ['select', 'unchanged'], ['tiles', 'unchanged']]


def test_rerun_after_a_failed_stage_resumes_at_that_stage(box, capsys):
    (box.stub_dir / 'fail-tiles').touch()
    assert box.run(through='tiles') == 1
    failed = last_log(box)
    assert states(failed) == [('select', 'ok'), ('mosaic', 'ok'), ('tiles', 'failed')]
    assert failed['reason'] == 'STOPPED at tiles: exit 1'
    assert not (box.out / 'morro-bay' / 'tiles' / 'public' / 'out.txt').exists()

    (box.stub_dir / 'fail-tiles').unlink()  # the cause is fixed; the same command again
    capsys.readouterr()
    assert box.run(through='tiles') == 0
    resumed = last_log(box)
    assert states(resumed) == [('select', 'unchanged'), ('mosaic', 'unchanged'), ('tiles', 'ok')]
    assert (resumed['outcome'], resumed['reason']) == ('complete', None)
    assert (box.out / 'morro-bay' / 'tiles' / 'public' / 'out.txt').read_text() == 'tiles'
    assert capsys.readouterr().out.splitlines()[-1] == 'run_region: morro-bay complete through tiles'


def test_changed_input_rebuilds_that_stage_and_everything_after_it(box):
    source = box.stub_dir / 'input-mosaic.txt'
    source.write_text('survey v1\n')
    assert box.run(through='tiles') == 0
    assert box.run(through='tiles') == 0
    assert last_log(box)['reason'] == 'nothing to do'

    source.write_text('survey v2\n')
    assert box.run(through='tiles') == 0
    changed = last_log(box)
    assert states(changed) == [('select', 'unchanged'), ('mosaic', 'ok'), ('tiles', 'ok')]
    assert changed['reason'] is None
    assert (box.out / 'morro-bay' / 'mosaic' / 'public' / 'out.txt').read_text() == 'survey v2\n'

    source.write_text('survey v1\n')  # back to v1: mosaic's v1 output was moved aside, so it rebuilds
    assert box.run(through='tiles') == 0
    # tiles' earlier v1 receipt is restored without a new attempt (its output bytes still re-hash)
    assert states(last_log(box)) == [('select', 'unchanged'), ('mosaic', 'ok'), ('tiles', 'unchanged')]


def test_receipt_file_is_the_stage_receipt():
    assert RR.receipt_file(RR.Path('/o'), 'morro-bay', 'mosaic', {'mosaic': ['--scope', 'public']}) == RR.Path(
        '/o/morro-bay/stages/mosaic.public.json')
    assert RR.receipt_file(RR.Path('/o'), 'morro-bay', 'census-bind', {}) == RR.Path('/o/morro-bay/stages/census_bind.json')


GEN, OTHER = 'a' * 64, 'b' * 64
DONE = {'generation': GEN, 'attempt': 1, 'started': '2026-11-28T03:00:00Z', 'status': 'ok'}


@pytest.mark.parametrize('before, after, state', [
    (None, DONE, 'ok'),  # first build
    (DONE, DONE, 'unchanged'),  # no-op
    (DONE, dict(DONE, inputs=[{'path': 'moved'}]), 'unchanged'),  # no-op that re-records a moved input path
    (dict(DONE, attempt=1, status='failed'), dict(DONE, attempt=2), 'ok'),  # retry after a failure
    (dict(DONE, generation=OTHER, generation_history={GEN: DONE}), DONE, 'unchanged'),  # earlier ok receipt restored
    (DONE, dict(DONE, started='2026-11-28T04:00:00Z'), 'ok'),  # a new attempt
    (DONE, None, 'ok'),  # receipt gone or unreadable after the step
    ({'generation': ['x'], 'attempt': 1, 'started': 's'}, {'generation': ['x'], 'attempt': 1, 'started': 's',
                                                           'status': 'ok'}, 'ok'),  # malformed: never unchanged
    (dict(DONE, attempt=True), dict(DONE, attempt=True), 'ok'),
])
def test_exit_zero_state(before, after, state):
    assert RR.exit_zero_state(before, after) == state


def test_symlinked_receipt_is_not_read(tmp_path):
    real = tmp_path / 'real.json'
    real.write_text(json.dumps(DONE))
    link = tmp_path / 'link.json'
    link.symlink_to(real)
    assert RR.read_receipt_doc(real) == DONE
    assert RR.read_receipt_doc(link) is None
    assert RR.read_receipt_doc(tmp_path / 'absent.json') is None
