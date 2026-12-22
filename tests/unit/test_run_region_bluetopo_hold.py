"""run_region holds right after select when select skipped BlueTopo originals with no normalized twin (AGE-828).

A BlueTopo original has three bands, so select reads it only through its normalized twin. A run pointed at a
cache without the twins recorded every tile as skipped and carried on: Channel Islands North was built with no
4 m BlueTopo and showed CoNED's 30 m offshore fill instead.
"""
from scripts.relief import run_region as RR
from tests._support import ROOT
from tests.unit.test_run_region import Box
from tests.unit.test_run_region_symlink_hold import row, write_selection

RAW = 'not an admissible single-band projected metre elevation grid'


def test_reasons_are_the_ones_select_writes():
    source = (ROOT / 'src' / 'skippercast' / 'relief' / 'select.py').read_text(encoding='utf-8')
    for reason in RR.NO_TWIN_SKIPS:
        assert f"'{reason}'" in source


def test_skipped_originals_are_counted_with_the_command_that_fixes_them(tmp_path):
    box = Box(tmp_path)
    write_selection(box.out, 'channel-islands-north', [
        row('/data/BlueTopo_A.tiff', 'noaa-bluetopo', RAW),
        row('/data/BlueTopo_B.tiff', 'noaa-bluetopo', 'no_admissible_normalized_twin'),
        row('/data/grid.tif', 'noaa-bluetopo', 'registry_public_display_allowed', 'included'),
        row('/data/coned.tif', 'usgs-coned-ca-8658', 'no_admissible_normalized_twin'),
    ])
    held = RR.unnormalized_bluetopo(box.cfg, box.out, 'channel-islands-north', '/norm/cache')
    assert held.startswith('channel-islands-north: select skipped 2 BlueTopo originals that have no normalized twin '
                           'in /norm/cache (first /data/BlueTopo_A.tiff)')
    assert (f'normalize --source PATH --family nbs_bluetopo --region channel-islands-north --out {box.out} '
            '--cache /norm/cache') in held


def test_other_skips_and_no_selection_pass(tmp_path):
    box = Box(tmp_path)
    write_selection(box.out, 'san-diego', [
        row('/data/out-of-region.tiff', 'noaa-bluetopo', 'grid does not overlap region'),
        row('/data/excluded.tiff', 'noaa-bluetopo', 'excluded_by_region_run_option'),
        row('/data/unbound.tiff', None, RAW),
    ])
    assert RR.unnormalized_bluetopo(box.cfg, box.out, 'san-diego', '/norm') is None
    assert RR.unnormalized_bluetopo(box.cfg, box.out, 'no-select-yet', '/norm') is None


def test_run_region_stops_after_select_and_names_the_cache_it_used(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv('SC_RELIEF_NORM', raising=False)
    monkeypatch.delenv('SC_RELIEF_OUT', raising=False)
    box = Box(tmp_path)
    box.cfg.spacing_check = lambda cfg, out, region: None
    write_selection(box.out, 'morro-bay', [row('/data/BlueTopo_A.tiff', 'noaa-bluetopo', RAW)])
    assert box.run(through='tiles') == RR.EXIT_HELD
    assert box.ran() == ['select']
    output = capsys.readouterr().out
    assert 'HELD after select: morro-bay: select skipped 1 BlueTopo originals' in output
    assert RR.DEFAULT_NORM in output
