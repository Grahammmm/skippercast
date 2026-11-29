import hashlib
import json

import pytest

from scripts.relief import regional_binding_receipt as binding


def put(path, obj):
    data = json.dumps(obj).encode()
    path.write_bytes(data)
    return {'want': hashlib.sha256(data).hexdigest(), 'path': str(path), 'ok': True}


@pytest.fixture
def case(tmp_path):
    root = tmp_path / 'inputs'
    root.mkdir()
    group: dict = {role: put(root / role, role) for role in ('coarse', 'water', 'basemap')}
    group['all_ok'] = True
    group['census'] = put(root / 'census', {'schema': 'sc-map-census/2', 'summary': {'region': 'bay'}})
    norm = {'census_sha256': group['census']['want'], 'norm_root': '/norm', 'sources': [{'grid': 'test'}]}
    for role, obj in {
        'coarse_receipt': {'region': 'bay', 'raster_sha256': group['coarse']['want'],
                           'rebuild_raster_sha256': group['coarse']['want'], 'coarse_source': 'noaa-bluetopo',
                           'coarse_date': '2026-08-01', 'licence': 'fixture'},
        'water_receipt': {'region_id': 'bay', 'candidate': {'sha256': group['water']['want']}, 'licence_basis': 'test'},
        'selector_audit': {**norm, 'region': 'bay', 'failures': []}, 'norm_manifest': norm,
    }.items():
        group[role] = put(root / role, obj)
    group['coarse_date'] = '2026-08-01'
    doc = {'shared': {'basemap': group.pop('basemap')}, 'regions': {'bay': group}}
    dest = tmp_path / 'saved.json'
    index = tmp_path / 'index'
    def args():
        pin = put(index, doc)['want']
        return ['bay', '--root', str(root), '--index', str(index), '--index-sha256', pin]
    return root, doc, dest, args


def test_replay_rechecks_both_held_inputs_and_saved_bytes(case):
    # A copied receipt or stale preflight `ok` line must not validate changed files.
    root, _, dest, args = case
    base = args()
    assert binding.main([*base, '--write-receipt', str(dest)]) == 0
    assert binding.main([*base, '--verify-receipt', str(dest)]) == 0
    content = dest.read_bytes()
    assert json.loads(content)['candidate_inputs']['inputs']['coarse']['path'] == str(root / 'coarse')
    dest.write_bytes(content + b' ')
    assert binding.main([*base, '--verify-receipt', str(dest)]) == 1
    assert binding.main([*base, '--write-receipt', str(dest)]) == 1
    assert dest.read_bytes() == content + b' '
    dest.write_bytes(content)
    (root / 'water').write_bytes(b'changed')
    assert binding.main([*base, '--verify-receipt', str(dest)]) == 1


def test_interrupted_write_does_not_consume_destination(case, monkeypatch):
    # ENOSPC after a short write must not publish an unusable receipt or lock out retry.
    from contextlib import contextmanager
    from pathlib import Path

    _, _, dest, args = case
    cmd = [*args(), '--write-receipt', str(dest)]
    real_open = Path.open

    @contextmanager
    def partial(stream):
        with stream as f:
            class BrokenWriter:
                def write(self, data):
                    f.write(data[:16])
                    raise OSError(28, 'No space left on device')
            yield BrokenWriter()

    def fail_write(path, mode='r', *a, **kw):
        stream = real_open(path, mode, *a, **kw)
        return partial(stream) if mode == 'xb' else stream

    with monkeypatch.context() as m:
        m.setattr(Path, 'open', fail_write)
        assert binding.main(cmd) == 1
    assert not dest.exists()
    assert binding.main(cmd) == 0
    assert binding.main([*args(), '--verify-receipt', str(dest)]) == 0


@pytest.mark.parametrize('fault', ['wrong-region', 'index-pin', 'water-region', 'audit-failure', 'missing', 'outside'])
def test_refusal_emits_no_binding(case, fault):
    # Even individually pinned JSON can mix regions, contain a failed audit, or point outside custody.
    root, doc, dest, args = case
    group = doc['regions']['bay']
    if fault == 'water-region':
        role = 'water_receipt'
        group[role] = put(root / role, dict(json.loads((root / role).read_bytes()), region_id='other'))
    if fault == 'audit-failure':
        role = 'selector_audit'
        group[role] = put(root / role, dict(json.loads((root / role).read_bytes()), failures=['bad twin']))
    if fault == 'missing':
        del group['coarse_receipt']
    if fault == 'outside':
        group['coarse'] = put(dest.parent / 'outside', 'coarse')
    base = args()
    if fault == 'wrong-region':
        base[0] = 'other'
    if fault == 'index-pin':
        base[-1] = '0' * 64
    assert binding.main([*base, '--write-receipt', str(dest)]) == 1
    assert not dest.exists()
