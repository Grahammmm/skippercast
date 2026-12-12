"""run_region.py --shore-edge (AGE-2225): tiles gets the zone's NOAA ocean GeoJSON only when asked.

tiles --water ends the relief at the official shoreline with an anti-aliased edge (#4134, #4139); the
region runner must be able to pass it, and an unflagged run must give tiles exactly the old argv.
"""
import pytest

from scripts.relief import run_region as RR
from tests.unit.test_run_region import ZONE_ARGS, Box


@pytest.fixture
def box(tmp_path, monkeypatch):
    monkeypatch.delenv('SC_RELIEF_NORM', raising=False)
    monkeypatch.delenv('SC_RELIEF_OUT', raising=False)
    return Box(tmp_path)


def tiles_argv(box):
    [call] = [call for call in box.calls() if call[0] == 'tiles']
    return call[5:]


def test_shore_edge_gives_tiles_the_zone_water(box):
    # Bug caught: the merged tiles --water was unreachable from a region build, so no released
    # region could get the shoreline edge.
    assert box.run('--shore-edge', through='zone') == 0
    assert tiles_argv(box) == ['--scope', 'public', '--water', '/in/water.geojson']
    [zone] = [call for call in box.calls() if call[0] == 'zone']
    assert zone[zone.index('--water') + 1] == '/in/water.geojson'


def test_without_shore_edge_tiles_argv_is_unchanged(box):
    # Bug caught: every region's tiles changing look on its next rebuild before G saw before/after.
    assert box.run(through='zone') == 0
    assert tiles_argv(box) == ['--scope', 'public']


@pytest.mark.parametrize('region, contours, shore, lighting', [
    ('trinidad-klamath', 'm-v1', True, True),
    ('trinidad-klamath', 'm-v1', False, False),
    ('trinidad-klamath', None, True, False),
    ('morro-bay', 'm-v1', True, False),
    ('crescent-city', 'm-v1', True, False),
])
def test_only_the_fine_trinidad_shore_overview_uses_contributor_light(box, region, contours, shore, lighting):
    flags = ['--shore-edge'] if shore else []
    if contours:
        flags += ['--contour-set', contours]
    assert box.run(*flags, region=region, through='zone') == 0
    expected = ['--scope', 'public']
    if shore:
        expected += ['--water', '/in/water.geojson']
    if lighting:
        expected.append('--bluetopo-lighting')
    assert tiles_argv(box) == expected
    assert all('--bluetopo-lighting' not in call for call in box.calls() if call[0] != 'tiles')


def test_unsupported_contour_option_cannot_start_the_overlay(box):
    with pytest.raises(SystemExit) as exc:
        box.run('--shore-edge', '--contour-set', 'v3', region='trinidad-klamath', through='zone')
    assert exc.value.code == 2 and box.calls() == []


def test_shore_edge_without_water_is_a_usage_error(box):
    no_water = ZONE_ARGS[:2] + ZONE_ARGS[4:]
    with pytest.raises(SystemExit) as exc:
        RR.main(['morro-bay', '--out', str(box.out), '--through', 'tiles', '--shore-edge', *no_water], box.cfg)
    assert exc.value.code == 2
    assert box.calls() == []
