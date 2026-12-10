"""Native queue receipt ordering, without running or publishing map jobs."""
import json

import pytest

from scripts.relief import region_fine as fine


@pytest.fixture
def queue(tmp_path):
    for name in ('todo', 'running', 'done', 'failed'):
        (tmp_path / name).mkdir()
    return tmp_path


def jobs():
    return [{'owner': 'AGE-2115', 'cwd': '/repo', 'argv': ['/python', 'run_region.py', 'morro-bay', '--through', phase]}
            for phase in fine.PHASES]


def finish(queue, phase, state='done', rc=0):
    todo = queue / 'todo' / f'age2585-fine-morro-bay-{phase}.json'
    job = json.loads(todo.read_text())
    job['rc'] = rc
    dest = queue / state / f'age2585-fine-morro-bay-{phase}.20261210T120000.json'
    dest.write_text(json.dumps(job))
    todo.unlink()


def test_repeat_advance_waits_then_requires_each_done_receipt(queue):
    for phase in fine.PHASES:
        assert fine.advance(jobs(), 'morro-bay', queue) == f'QUEUED {phase}'
        assert fine.advance(jobs(), 'morro-bay', queue).startswith('WAIT ')
        finish(queue, phase)
    assert fine.advance(jobs(), 'morro-bay', queue) == 'DONE'


def test_failed_phase_stops_successor(queue):
    assert fine.advance(jobs(), 'morro-bay', queue) == 'QUEUED tiles'
    finish(queue, 'tiles', 'failed', 'lost')
    with pytest.raises(ValueError, match='tiles failed'):
        fine.advance(jobs(), 'morro-bay', queue)
    assert not list((queue / 'todo').iterdir())


def test_receipt_must_bind_argv(queue):
    fine.advance(jobs(), 'morro-bay', queue)
    finish(queue, 'tiles')
    changed = jobs()
    changed[0]['argv'].append('--different')
    with pytest.raises(ValueError, match='does not match'):
        fine.advance(changed, 'morro-bay', queue)


def test_running_never_publishes_successor_without_done(queue):
    fine.advance(jobs(), 'morro-bay', queue)
    todo = queue / 'todo/age2585-fine-morro-bay-tiles.json'
    running = queue / 'running/age2585-fine-morro-bay-tiles.20261210T120000.json'
    todo.rename(running)
    assert fine.advance(jobs(), 'morro-bay', queue).startswith('WAIT')
    assert not list((queue / 'todo').iterdir())


def test_newest_failed_run_refuses_even_if_older_run_succeeded(queue):
    fine.advance(jobs(), 'morro-bay', queue)
    finish(queue, 'tiles')
    failure = queue / 'failed/age2585-fine-morro-bay-tiles.20261210T120001.json'
    failure.write_text(json.dumps({**jobs()[0], 'rc': 'lost'}))
    with pytest.raises(ValueError, match='tiles failed'):
        fine.advance(jobs(), 'morro-bay', queue)
    assert not list((queue / 'todo').iterdir())


def test_newest_success_after_manual_retry_advances(queue):
    fine.advance(jobs(), 'morro-bay', queue)
    finish(queue, 'tiles', 'failed', 2)
    success = queue / 'done/age2585-fine-morro-bay-tiles.20261210T120001.json'
    success.write_text(json.dumps({**jobs()[0], 'rc': 0}))
    assert fine.advance(jobs(), 'morro-bay', queue) == 'QUEUED contours'


def test_out_of_order_receipt_refuses(queue):
    receipt = queue / 'done/age2585-fine-morro-bay-contours.20261210T120000.json'
    receipt.write_text(json.dumps({**jobs()[1], 'rc': 0}))
    with pytest.raises(ValueError, match='out-of-order'):
        fine.advance(jobs(), 'morro-bay', queue)
