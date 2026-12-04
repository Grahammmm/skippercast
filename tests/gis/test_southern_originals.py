"""The originals receipt must bind actual bytes and the reviewed header, not just paths."""
import hashlib
import json

import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin

from scripts.relief import southern_originals as so


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


@pytest.fixture
def inputs(tmp_path):
    tile = tmp_path / so.FAMILY / 'synthetic.tiff'
    tile.parent.mkdir()
    with rasterio.open(tile, 'w', driver='GTiff', width=2, height=2, count=1,
                       dtype='float32', crs='EPSG:26911+5703', nodata=float('nan'),
                       transform=from_origin(378351, 3700001, 2, 2)) as ds:
        ds.write(np.zeros((1, 2, 2), dtype='float32'))
        ds.set_band_description(1, 'Elevation')
        ds.set_band_unit(1, 'm')
    raw = tile.read_bytes()
    size, sha = len(raw), digest(raw)
    src = dict(family=so.FAMILY, size=size, sha256=sha, dest=tile.relative_to(tmp_path).as_posix())
    row = dict(path=str(tile), family=so.FAMILY, status='ok', kind='elevation',
               admissible_now=True, hold_reason=None, size=size, sha256_receipt=sha)
    # Inventory v2 contains two independent observations of each accepted tile.
    return tile, tmp_path, {str(tile): [row, dict(row)]}, {src['dest']: [src]}


def test_one_flipped_byte_cannot_pass_two_matching_receipts(inputs):
    tile, *rest = inputs
    raw = tile.read_bytes()
    altered = raw[:-1] + bytes([raw[-1] ^ 1])
    tile.write_bytes(altered)
    with pytest.raises(ValueError) as err:
        so.verify_tile(tile, *rest)
    assert all(s in str(err.value) for s in (str(tile), digest(raw), digest(altered)))


def test_other_store_cannot_supply_a_tile(inputs):
    _, root, inv, cat = inputs
    wrong = root / 'skippercast-noaa-south' / 'raw' / 'synthetic.tif'
    wrong.parent.mkdir(parents=True)
    wrong.touch()
    with pytest.raises(ValueError, match='wrong path or not held'):
        so.verify_tile(wrong, root, inv, cat)


def test_odd_whole_metre_accepted_but_fractional_origin_refused(inputs):
    tile, *rest = inputs
    assert so.verify_tile(tile, *rest)['res'] == 2
    with rasterio.open(tile, 'r+') as ds:
        ds.transform = from_origin(378351.5, 3700001, 2, 2)
    with pytest.raises(ValueError, match='invalid header'):
        so.header(tile)


def _cli_inputs(inputs, summary):
    tile, root, inv, cat = inputs
    geofetch = root / '_geofetch'
    geofetch.mkdir()
    census = {'files': [{'path': str(tile), 'family': so.FAMILY}]}
    if summary is not None:
        census['summary'] = summary
    artifacts = dict(census=(root / 'census.json', census),
                     inventory=(root / 'inventory.jsonl', inv[str(tile)][0]),
                     catalog=(geofetch / 'catalog.jsonl', next(iter(cat.values()))[0]))
    argv = [so.REGIONS[0], '--seafloor-root', str(root)]
    for key, (path, doc) in artifacts.items():
        raw = json.dumps(doc).encode() + b'\n'
        path.write_bytes(raw)
        if key != 'catalog':
            argv.extend([f'--{key}', str(path)])
        argv.extend([f'--{key}-sha256', digest(raw)])
    return argv, artifacts


def test_receipt_is_atomic_and_repeatable(inputs, capsys):
    argv, artifacts = _cli_inputs(inputs, {'region': so.REGIONS[0]})
    assert so.main(argv) == 0
    first = capsys.readouterr().out
    assert json.loads(first)['unique_tiles'] == 1
    assert so.main(argv) == 0
    assert capsys.readouterr().out == first
    artifacts['catalog'][0].write_bytes(b'{}\n')
    assert so.main(argv) == 1
    refused = capsys.readouterr()
    assert not refused.out
    assert 'input pin mismatch' in refused.err


@pytest.mark.parametrize('summary', [{'region': so.REGIONS[4]}, {}, None, ['santa-barbara-channel'],
                                     {'region': so.REGIONS[0].upper()}, {'region': so.REGIONS[0] + ' '}],
                         ids=['other-region', 'no-region', 'no-summary', 'summary-not-object',
                              'case-variant', 'trailing-space'])
def test_census_for_another_region_is_refused_before_screening(inputs, capsys, monkeypatch, summary):
    argv, _ = _cli_inputs(inputs, summary)
    monkeypatch.setattr(so, 'verify_tile', lambda *a, **k: pytest.fail('screened a mis-bound census'))
    assert so.main(argv) == 1
    refused = capsys.readouterr()
    assert refused.out == ''
    assert 'census summary.region' in refused.err and repr(so.REGIONS[0]) in refused.err
