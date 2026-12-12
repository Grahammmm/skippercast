"""census_realpaths.py copies a census with symlink-crossing row paths resolved to proven real files
(AGE-828; AGE-2585 427c75c7: Point Arena-Bodega held after select on 12 CoNED rows behind seafloor-data-1)."""
import hashlib
import json
import shlex
import subprocess

import pytest

from scripts.relief import census_realpaths as CR
from scripts.relief import run_region as RR
from tests.unit.test_run_region_symlink_hold import write_selection


def tree(tmp_path, body=b'grid-bytes'):
    real = tmp_path / 'backup' / 'data'
    real.mkdir(parents=True)
    (real / 'a.tif').write_bytes(body)
    (real / 'b.tif').write_bytes(b'other')
    (tmp_path / 'link').symlink_to(tmp_path / 'backup')
    return real


def census(tmp_path, rows):
    path = tmp_path / 'census.json'
    path.write_text(json.dumps({'schema': 'x', 'summary': {'n': len(rows)}, 'files': rows}))
    return path


def row(path, body, **extra):
    return {'id': path.rsplit('/', 1)[-1], 'path': path, 'size': len(body),
            'sha256': None, 'sha256_receipt': hashlib.sha256(body).hexdigest(), **extra}


def test_rebinds_only_linked_rows_and_prints_the_run_region_pair(tmp_path, capsys):
    real = tree(tmp_path)
    linked = row(str(tmp_path / 'link' / 'data' / 'a.tif'), b'grid-bytes', family='coned_northern')
    plain = row(str(real / 'b.tif'), b'other')
    src = census(tmp_path, [linked, plain])
    before = src.read_bytes()
    to = tmp_path / 'new.json'
    assert CR.main(['--census', str(src), '--to', str(to)]) == 0
    doc = json.loads(to.read_bytes())
    assert [r['path'] for r in doc['files']] == [str(real / 'a.tif'), str(real / 'b.tif')]
    assert doc['files'][0]['family'] == 'coned_northern' and doc['summary'] == {'n': 2}
    assert not any(CR.crosses_symlink(r['path']) for r in doc['files'])
    assert src.read_bytes() == before
    out = capsys.readouterr().out
    assert 'rebound 1 rows to their real files (1 kept)' in out
    assert f'run_region: --census {to} --census-sha256 {hashlib.sha256(to.read_bytes()).hexdigest()}' in out


@pytest.mark.parametrize('change, why', [
    (dict(size=99), 'has size 10, census says 99'),
    (dict(sha256_receipt='0' * 64), 'has SHA-256'),
    (dict(sha256='f' * 64), 'has SHA-256'),
    (dict(sha256_receipt=None), 'records no SHA-256'),
])
def test_any_mismatch_refuses_and_writes_nothing(tmp_path, capsys, change, why):
    tree(tmp_path)
    linked = {**row(str(tmp_path / 'link' / 'data' / 'a.tif'), b'grid-bytes'), **change}
    src = census(tmp_path, [linked])
    to = tmp_path / 'new.json'
    assert CR.main(['--census', str(src), '--to', str(to)]) == 1
    assert not to.exists()
    assert why in capsys.readouterr().err


def test_missing_real_file_refuses(tmp_path, capsys):
    tree(tmp_path)
    src = census(tmp_path, [row(str(tmp_path / 'link' / 'data' / 'gone.tif'), b'x')])
    assert CR.main(['--census', str(src), '--to', str(tmp_path / 'new.json')]) == 1
    assert 'refused, nothing written' in capsys.readouterr().err


def test_existing_target_and_nothing_to_rebind_refuse(tmp_path, capsys):
    real = tree(tmp_path)
    src = census(tmp_path, [row(str(real / 'a.tif'), b'grid-bytes')])
    taken = tmp_path / 'taken.json'
    taken.write_text('{}')
    with pytest.raises(SystemExit):
        CR.main(['--census', str(src), '--to', str(taken)])
    assert taken.read_text() == '{}'
    assert CR.main(['--census', str(src), '--to', str(tmp_path / 'new.json')]) == 1
    assert 'crosses a symlink; use it as is' in capsys.readouterr().err
    assert not (tmp_path / 'new.json').exists()


@pytest.mark.gis
def test_select_accepts_every_rebound_path(tmp_path):
    from skippercast.relief import select

    tree(tmp_path)
    linked = str(tmp_path / 'link' / 'data' / 'a.tif')
    with pytest.raises(ValueError, match='symlink input refused'):
        select.local_path(linked)
    src = census(tmp_path, [row(linked, b'grid-bytes')])
    to = tmp_path / 'new.json'
    assert CR.main(['--census', str(src), '--to', str(to)]) == 0
    assert select.local_path(json.loads(to.read_bytes())['files'][0]['path']).is_file()


def test_the_command_run_region_prints_runs_as_displayed(tmp_path):
    """#4323 RETURN: the hold named a non-executable script; run the exact displayed argv."""
    tree(tmp_path)
    linked = str(tmp_path / 'link' / 'data' / 'a.tif')
    src = census(tmp_path, [row(linked, b'grid-bytes')])
    to = tmp_path / 'new.json'
    write_selection(tmp_path / 'out', 'r', [{'path': linked, 'source_id': 's', 'reason': RR.SYMLINK_SKIP}])
    held = RR.symlinked_census_rows(tmp_path / 'out', 'r')
    shown = held.split('(same size and SHA-256): ', 1)[1].split(', then rerun', 1)[0]
    argv = [{'CENSUS': str(src), 'NEW': str(to)}.get(part, part) for part in shlex.split(shown)]
    done = subprocess.run(argv, capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, done.stderr
    assert f'--census-sha256 {hashlib.sha256(to.read_bytes()).hexdigest()}' in done.stdout
    assert not CR.crosses_symlink(json.loads(to.read_bytes())['files'][0]['path'])
