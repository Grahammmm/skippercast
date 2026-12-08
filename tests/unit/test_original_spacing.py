"""scripts/relief/original_spacing.py and run_region's stop after select (AGE-828).

ft-v3 contours withhold every selected original whose per-original grid spacing is not pinned in
catalog/sources.json. A region built that way passes QA with an empty contour set after hours of
tiles (San Diego, 2026-12-08: 58 BlueTopo originals, 0 contour lines). The check names them right
after select, and --write pins measured spacings without disturbing the rest of the catalog.
"""
import hashlib
import json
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
