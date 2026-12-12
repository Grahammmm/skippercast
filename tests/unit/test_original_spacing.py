"""scripts/relief/original_spacing.py and run_region's stop after select (AGE-828).

ft-v3 contours withhold every selected original whose per-original grid spacing is not pinned in
catalog/sources.json. A region built that way passes QA with an empty contour set after hours of
tiles (San Diego, 2026-12-08: 58 BlueTopo originals, 0 contour lines). The check names them right
after select, and --write pins measured spacings without disturbing the rest of the catalog.
"""
import hashlib
import json
import shutil
import subprocess

import pytest

from scripts.relief import original_spacing as OS, run_region as RR
from tests._support import ROOT
from tests.unit.test_run_region import Box

PINNED = '1' * 64
UNPINNED = '2' * 64
CATALOG = '''{
  "sources": [
    {
      "id": "noaa-bluetopo",
      "name": "BlueTopo \\u2013 note",
      "native_resolution_m_by_original_sha256": {
        "%s": 4
      }
    },
    {
      "id": "usgs-coned-ca-8658",
      "name": "CoNED °"
    }
  ]
}
''' % PINNED


def select_table(out, region, originals, coned=0):
    table = out / region / 'select' / 'sources.json'
    rows = []
    for i, original in enumerate(originals):
        tile = out / 'norm' / str(i)
        tile.mkdir(parents=True)
        (tile / 'sidecar.json').write_text(json.dumps({'original_sha256': original}))
        rows.append({'id': f'noaa-bluetopo-{i}', 'source_id': 'noaa-bluetopo', 'rights_class': 'public',
                     'path': str(tile / 'grid.tif'), 'support_path': str(tile / 'support.tif'), 'sha256': '9' * 64})
    rows += [{'id': f'usgs-coned-ca-8658-{i}', 'source_id': 'usgs-coned-ca-8658', 'rights_class': 'public',
              'path': f'/data/coned-{i}.tif', 'support_path': None, 'sha256': str(i) * 64} for i in range(coned)]
    table.parent.mkdir(parents=True)
    table.write_text(json.dumps({'schema_version': 1, 'scope': 'public', 'sources': rows}))


@pytest.fixture
def catalog(tmp_path):
    path = tmp_path / 'sources.json'
    path.write_text(CATALOG, encoding='utf-8')
    return path


def test_unpinned_originals_are_named_and_unreviewed_sources_are_only_noted(tmp_path, catalog):
    select_table(tmp_path, 'san-diego', [PINNED, UNPINNED], coned=2)
    missing, notes = OS.withheld(tmp_path, 'san-diego', catalog)
    assert [(row['selection_id'], row['original_sha256']) for row in missing] == [('noaa-bluetopo-1', UNPINNED)]
    assert notes == {'usgs-coned-ca-8658': 2}
    lines = OS.summary('san-diego', (missing, notes))
    assert lines[0].startswith('san-diego: 1 selected originals have no reviewed grid spacing')
    assert OS.main(['--region', 'san-diego', '--out', str(tmp_path), '--catalog', str(catalog)]) == OS.EXIT_UNPINNED


def test_all_pinned_passes_and_a_region_without_select_is_not_checked(tmp_path, catalog):
    select_table(tmp_path, 'arena', [PINNED])
    assert OS.withheld(tmp_path, 'arena', catalog) == ([], {})
    assert OS.main(['--region', 'arena', '--out', str(tmp_path), '--catalog', str(catalog)]) == 0
    assert OS.withheld(tmp_path, 'nowhere', catalog) is None


def test_write_rewrites_only_the_map_block_and_keeps_existing_values(catalog):
    rows = [{'source_id': 'noaa-bluetopo', 'original_sha256': UNPINNED, 'spacing_m': 16.0}]
    assert OS.write_pins(catalog, rows) == 1
    text = catalog.read_text(encoding='utf-8')
    assert text == CATALOG.replace(f'"{PINNED}": 4\n', f'"{PINNED}": 4,\n        "{UNPINNED}": 16.0\n')
    assert OS.write_pins(catalog, rows) == 0  # already pinned at the measured value
    with pytest.raises(ValueError, match='already pinned'):
        OS.write_pins(catalog, [{**rows[0], 'spacing_m': 4.0}])
    assert catalog.read_text(encoding='utf-8') == text


def test_run_region_stops_after_select_when_contours_would_be_withheld(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv('SC_RELIEF_NORM', raising=False)
    monkeypatch.delenv('SC_RELIEF_OUT', raising=False)
    box = Box(tmp_path)
    box.cfg.spacing_check = lambda cfg, out, region: f'{region}: 1 selected originals have no reviewed grid spacing'
    assert box.run(through='tiles') == RR.EXIT_HELD
    assert box.ran() == ['select']
    assert 'HELD after select: morro-bay: 1 selected originals' in capsys.readouterr().out


def test_run_region_default_check_reads_the_producer_catalog(tmp_path):
    # The real check against this checkout's catalog: an original no catalog pins holds the run.
    cfg = RR.Config(region_py=ROOT / 'scripts' / 'relief' / 'region.py')
    original = hashlib.sha256(b'never pinned').hexdigest()
    select_table(tmp_path, 'san-diego', [original])
    held = RR.unpinned_spacing(cfg, tmp_path, 'san-diego')
    assert held.startswith('san-diego: 1 selected originals have no reviewed grid spacing')
    # The printed recovery command names the interpreter (the script is not executable) and runs.
    script = ROOT / 'scripts' / 'relief' / 'original_spacing.py'
    command = f'{cfg.python} {script} --region san-diego --out {tmp_path} --write --audit FILE'
    assert command in held
    check = subprocess.run([cfg.python, str(script), '--region', 'san-diego', '--out', str(tmp_path)],
                           capture_output=True, text=True)
    assert check.returncode == OS.EXIT_UNPINNED
    assert f'pin them: {cfg.python} {script} --region san-diego --out {tmp_path} --write' in check.stdout
    assert RR.unpinned_spacing(cfg, tmp_path, 'no-select-yet') is None
    stub = RR.Config(region_py=tmp_path / 'stub' / 'region.py')  # a checkout without the script is not checked
    assert RR.unpinned_spacing(stub, tmp_path, 'san-diego') is None


def coned_table(out, region, cells):
    """An unpinned direct CoNED original per cell size (m), each a real tiny GeoTIFF (no sidecar, no support)."""
    rasterio = pytest.importorskip('rasterio')
    import numpy as np
    from rasterio.transform import from_origin
    table = out / region / 'select' / 'sources.json'
    table.parent.mkdir(parents=True)
    rows = []
    for i, cell in enumerate(cells):
        path = out / f'coned-{i}.tif'
        with rasterio.open(path, 'w', driver='GTiff', height=4, width=4, count=1, dtype='float32', crs='EPSG:32610',
                           transform=from_origin(700000, 3900000, cell, cell)) as dst:
            dst.write(np.zeros((4, 4), 'float32'), 1)
        rows.append({'id': f'usgs-coned-ca-8658-{i}', 'source_id': 'usgs-coned-ca-8658', 'rights_class': 'public',
                     'path': str(path), 'support_path': None, 'sha256': str(i + 1) * 64, 'resolution_m': 1,
                     'priority_class': 'compiled'})
    table.write_text(json.dumps({'schema_version': 1, 'scope': 'public', 'sources': rows}))


def coned_catalog(tmp_path):
    path = tmp_path / 'sources.json'
    path.write_text(json.dumps({'sources': [{'id': 'usgs-coned-ca-8658', 'native_resolution_m_by_original_sha256': {}}]}))
    return path


def test_metre_set_accepts_an_unpinned_1m_coned_original_but_not_an_ineligible_one(tmp_path):
    coned_table(tmp_path, 'morro-bay', [1, 2])  # a 1 m lattice and a 2 m lattice
    catalog = coned_catalog(tmp_path)
    missing, _ = OS.withheld(tmp_path, 'morro-bay', catalog)  # ft-v3: both withheld
    assert [row['selection_id'] for row in missing] == ['usgs-coned-ca-8658-0', 'usgs-coned-ca-8658-1']
    missing, _ = OS.withheld(tmp_path, 'morro-bay', catalog, metre=True)
    assert [row['selection_id'] for row in missing] == ['usgs-coned-ca-8658-1']


def test_run_region_preflight_is_set_aware(tmp_path):
    cfg = RR.Config(region_py=ROOT / 'scripts' / 'relief' / 'region.py')
    coned_table(tmp_path, 'morro-bay', [1])
    # The real catalog does not pin this original: ft-v3 holds, m-v1 accepts the 1 m lattice.
    assert RR.unpinned_spacing(cfg, tmp_path, 'morro-bay').startswith('morro-bay: 1 selected originals')
    assert RR.unpinned_spacing(cfg, tmp_path, 'morro-bay', contour_set='m-v1') is None
    coned_table(tmp_path / 'b', 'morro-bay', [2])
    assert RR.unpinned_spacing(cfg, tmp_path / 'b', 'morro-bay', contour_set='m-v1').startswith('morro-bay: 1 selected')
    assert RR.selected_set({'contours': ['--set', 'm-v1']}) == {'contour_set': 'm-v1'}
    assert RR.selected_set({'contours': []}) == {}


def real_check_box(tmp_path, monkeypatch, cells):
    """A driver Box whose default spacing check reads the producer's real original_spacing.py and a copy
    of the real catalog (<stub>/original_spacing.py, <stub>/../../catalog/sources.json)."""
    monkeypatch.delenv('SC_RELIEF_NORM', raising=False)
    monkeypatch.delenv('SC_RELIEF_OUT', raising=False)
    (tmp_path / 'host').mkdir()
    box = Box(tmp_path / 'host')
    assert box.cfg.spacing_check is RR.unpinned_spacing
    (box.stub_dir / 'original_spacing.py').symlink_to(ROOT / 'scripts' / 'relief' / 'original_spacing.py')
    (tmp_path / 'catalog').mkdir()
    shutil.copyfile(ROOT / 'catalog' / 'sources.json', tmp_path / 'catalog' / 'sources.json')
    coned_table(box.out, 'morro-bay', cells)
    return box


@pytest.mark.parametrize('cells, flags, held', [
    ([1], (), 1),                           # ft-v3 default: an unpinned 1 m CoNED original stays held
    ([1], ('--contour-set', 'm-v1'), 0),    # m-v1: the eligible 1 m lattice continues past select
    ([2], ('--contour-set', 'm-v1'), 1),    # m-v1: an ineligible 2 m lattice is still held
    ([2, 1], ('--contour-set', 'm-v1'), 1),  # the ineligible one before and after a valid sibling
    ([1, 2], ('--contour-set', 'm-v1'), 1),
])
def test_driver_after_select_uses_the_real_spacing_check(tmp_path, monkeypatch, capsys, cells, flags, held):
    """The guarded driver itself on real GeoTIFF originals (RETURN 2 on #4312): exit and stages per case."""
    box = real_check_box(tmp_path, monkeypatch, cells)
    code = box.run(*flags, through='mosaic')
    out = capsys.readouterr().out
    if held:
        assert code == RR.EXIT_HELD and box.ran() == ['select']
        assert f'HELD after select: morro-bay: {held} selected originals' in out
    else:
        assert code == 0 and box.ran() == ['select', 'mosaic']
        assert 'HELD' not in out


def test_driver_held_on_ft_v3_continues_with_m_v1_on_the_same_out(tmp_path, monkeypatch, capsys):
    box = real_check_box(tmp_path, monkeypatch, [1])
    assert box.run(through='mosaic') == RR.EXIT_HELD
    assert box.run('--contour-set', 'm-v1', through='mosaic') == 0
    assert box.ran()[-1] == 'mosaic' and box.ran().count('mosaic') == 1
    assert box.run(through='mosaic') == RR.EXIT_HELD  # dropping the flag holds again
    assert box.ran().count('mosaic') == 1
