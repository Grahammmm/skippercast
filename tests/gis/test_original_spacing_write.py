"""original_spacing.py --write against real (synthetic) original rasters (skippercast #4101 review).

--write must pin the original raster's own pixel spacing, never a normalized grid's, and refuse an
original whose bytes, transform or geometry do not match what select bound, leaving the catalog
byte-identical.
"""
import hashlib
import json

import pytest

from scripts.relief import original_spacing as OS

pytestmark = pytest.mark.gis

PINNED = '1' * 64
CATALOG = '''{
  "sources": [
    {
      "id": "noaa-bluetopo",
      "native_resolution_m_by_original_sha256": {
        "%s": 4
      }
    }
  ]
}
''' % PINNED
REGION = 'san-diego'


def original_tif(path, *, crs='EPSG:26911', res=(4.0, 4.0)):
    rasterio = pytest.importorskip('rasterio')
    from rasterio.transform import from_origin

    transform = from_origin(478842.0, 3609770.0, *res) if crs != 'EPSG:4326' else from_origin(-117.3, 32.9, *res)
    with rasterio.open(path, 'w', driver='GTiff', width=8, height=8, count=1, dtype='float32', crs=crs,
                       transform=transform) as dst:
        dst.write(_depths(), 1)
    return list(transform)[:6]


def _depths():
    import numpy as np

    return np.full((8, 8), -5.0, dtype='float32')


def build(tmp_path, *, crs='EPSG:26911', res=(4.0, 4.0), sidecar_sha=None, sidecar_transform=None):
    out = tmp_path / 'out'
    original = tmp_path / 'orig' / 'BlueTopo_X.tiff'
    original.parent.mkdir(parents=True)
    transform = original_tif(original, crs=crs, res=res)
    digest = hashlib.sha256(original.read_bytes()).hexdigest()
    tile = tmp_path / 'norm' / digest
    tile.mkdir(parents=True)
    # The normalized grid has 2 m pixels: the pin must come from the 4 m original, not from here.
    (tile / 'sidecar.json').write_text(json.dumps({'original_sha256': sidecar_sha or digest, 'resolution_m': 2.0,
                                                   'source_transform': sidecar_transform or transform}))
    select = out / REGION / 'select'
    select.mkdir(parents=True)
    row = {'id': 'noaa-bluetopo-0', 'source_id': 'noaa-bluetopo', 'rights_class': 'public',
           'path': str(tile / 'grid.tif'), 'support_path': str(tile / 'support.tif'), 'sha256': '9' * 64,
           'resolution_m': 2.0}
    (select / 'sources.json').write_text(json.dumps({'schema_version': 1, 'scope': 'public', 'sources': [row]}))
    (select / 'selection.json').write_text(json.dumps({'files': [
        {'id': 'noaa-bluetopo-0', 'decision': 'included', 'path': str(original), 'source_id': 'noaa-bluetopo'}]}))
    catalog = tmp_path / 'sources.json'
    catalog.write_text(CATALOG, encoding='utf-8')
    return out, catalog, digest, original


def run(out, catalog, audit):
    return OS.main(['--region', REGION, '--out', str(out), '--catalog', str(catalog), '--write', '--audit', str(audit)])


def test_write_pins_the_original_raster_spacing_and_records_the_audit(tmp_path):
    out, catalog, digest, original = build(tmp_path)
    audit = tmp_path / 'audit.json'
    assert run(out, catalog, audit) == 0
    pins = json.loads(catalog.read_text())['sources'][0]['native_resolution_m_by_original_sha256']
    assert pins == {PINNED: 4, digest: 4.0}
    record, = json.loads(audit.read_text())['originals']
    assert (record['original'], record['original_sha256'], record['spacing_m']) == (str(original), digest, 4.0)
    assert OS.main(['--region', REGION, '--out', str(out), '--catalog', str(catalog)]) == 0


def test_write_accepts_float_noise_in_a_square_pixel_and_pins_the_rounded_spacing(tmp_path):
    # A real CoNED 8658 original reads 1.0000000000000013 x 1.0 m through its stored transform.
    out, catalog, digest, _ = build(tmp_path, res=(4.0000000000000013, 4.0))
    assert run(out, catalog, tmp_path / 'audit.json') == 0
    pins = json.loads(catalog.read_text())['sources'][0]['native_resolution_m_by_original_sha256']
    assert pins[digest] == 4.0


@pytest.mark.parametrize('case', ['hash', 'transform', 'geographic', 'non-square'])
def test_write_refuses_a_mismatched_original_and_leaves_the_catalog_unchanged(tmp_path, case, capsys):
    kwargs = {'hash': {'sidecar_sha': 'f' * 64},
              'transform': {'sidecar_transform': [4.0, 0.0, 1.0, 0.0, -4.0, 2.0]},
              'geographic': {'crs': 'EPSG:4326', 'res': (0.0001, 0.0001)},
              'non-square': {'res': (4.0, 8.0)}}[case]
    out, catalog, _, _ = build(tmp_path, **kwargs)
    before = catalog.read_bytes()
    assert run(out, catalog, tmp_path / 'audit.json') == 1
    assert 'REFUSED, catalog unchanged' in capsys.readouterr().out
    assert catalog.read_bytes() == before
    assert not (tmp_path / 'audit.json').exists()
