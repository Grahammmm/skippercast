"""run_region holds right after select when select skipped census rows behind a symlink (AGE-828).

select refuses an input path that crosses a symlink, records the row as skipped and carries on, so
the region built without that source and nothing failed: Fort Bragg and Point Arena-Bodega dropped
their CoNED 9181 tiles once seafloor-data-1 became a symlink, and Fort Bragg r1 failed QA hours later.
"""
import json

from scripts.relief import run_region as RR
from tests._support import ROOT
from tests.unit.test_run_region import Box


def write_selection(out, region, files):
    path = out / region / 'select' / 'selection.json'
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({'schema_version': 1, 'scope': 'public', 'region': region, 'files': files}))


def row(path, source, reason, decision='skipped'):
    return {'path': path, 'source_id': source, 'decision': decision, 'reason': reason}


def test_reason_is_the_one_select_writes():
    source = (ROOT / 'src' / 'skippercast' / 'relief' / 'select.py').read_text(encoding='utf-8')
    assert f"raise ValueError('{RR.SYMLINK_SKIP}')" in source


def test_symlinked_rows_are_named_by_source(tmp_path):
    write_selection(tmp_path, 'fort-bragg-point-arena', [
        row('/data/link/coned_074_019.tif', 'usgs-coned-ca-9181', RR.SYMLINK_SKIP),
        row('/data/link/coned_075_019.tif', 'usgs-coned-ca-9181', RR.SYMLINK_SKIP),
        row('/data/link/other.tif', None, RR.SYMLINK_SKIP),
        row('/data/bt.tif', 'noaa-bluetopo', 'registry_public_display_allowed', 'included'),
        row('/data/x.tif', 'usace-ncmp-ca-8482', 'excluded_by_region_run_option'),
    ])
    held = RR.symlinked_census_rows(tmp_path, 'fort-bragg-point-arena')
    assert held.startswith('fort-bragg-point-arena: select skipped 3 census rows because their path crosses a symlink '
                           '((no source id) 1, usgs-coned-ca-9181 2; first /data/link/coned_074_019.tif)')
    assert held.endswith('resolved to the real file (same size and SHA-256), then rerun')


def test_no_symlinked_rows_or_no_select_passes(tmp_path):
    write_selection(tmp_path, 'san-diego', [row('/data/bt.tif', 'noaa-bluetopo', 'original_missing')])
    assert RR.symlinked_census_rows(tmp_path, 'san-diego') is None
    assert RR.symlinked_census_rows(tmp_path, 'no-select-yet') is None


def test_unreadable_selection_holds(tmp_path):
    path = tmp_path / 'arena' / 'select' / 'selection.json'
    path.parent.mkdir(parents=True)
    path.write_text('{not json')
    assert RR.symlinked_census_rows(tmp_path, 'arena').startswith(f'cannot read {path}')


def test_run_region_stops_after_select_before_the_spacing_check(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv('SC_RELIEF_NORM', raising=False)
    monkeypatch.delenv('SC_RELIEF_OUT', raising=False)
    box = Box(tmp_path)
    spacing = []
    box.cfg.spacing_check = lambda cfg, out, region: spacing.append(region)
    write_selection(box.out, 'morro-bay', [row('/data/link/a.tif', 'usgs-coned-ca-8657', RR.SYMLINK_SKIP)])
    assert box.run(through='tiles') == RR.EXIT_HELD
    assert box.ran() == ['select']
    assert spacing == []
    assert 'HELD after select: morro-bay: select skipped 1 census rows' in capsys.readouterr().out


def test_run_region_continues_when_select_skipped_nothing_behind_a_symlink(tmp_path, monkeypatch):
    monkeypatch.delenv('SC_RELIEF_NORM', raising=False)
    monkeypatch.delenv('SC_RELIEF_OUT', raising=False)
    box = Box(tmp_path)
    box.cfg.spacing_check = lambda cfg, out, region: None
    write_selection(box.out, 'morro-bay', [row('/data/a.tif', 'noaa-bluetopo', 'original_missing')])
    assert box.run(through='mosaic') == 0
    assert box.ran() == ['select', 'mosaic']


def test_run_region_passes_the_selected_contour_set_to_the_spacing_check(tmp_path, monkeypatch):
    monkeypatch.delenv('SC_RELIEF_NORM', raising=False)
    monkeypatch.delenv('SC_RELIEF_OUT', raising=False)
    box = Box(tmp_path)
    seen = []
    box.cfg.spacing_check = lambda cfg, out, region, **kw: seen.append(kw)
    write_selection(box.out, 'morro-bay', [row('/data/a.tif', 'noaa-bluetopo', 'original_missing')])
    assert box.run(through='mosaic') == 0
    assert box.run('--contour-set', 'm-v1', through='mosaic') in (0, RR.EXIT_HELD)
    assert seen[0] == {} and {'contour_set': 'm-v1'} in seen
