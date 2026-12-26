"""Each region's saved closed areas are that region's own.

/map's "Am I in a closed area?" reads the file region.json names (assets.protected_areas) until the live
check answers, and has only that file without signal. A file of another coast answers "outside" in closed
water, so a region may share a file only when the file was taken for its bounds and its areas lie there.
"""
import json

import pytest

from skippercast.platform.protected_areas import assess_snapshot_binding
from tests._support import ROOT

REGIONS = sorted(p.parent.name for p in (ROOT / 'regions').glob('*/region.json'))


def read(path):
    return json.loads((ROOT / path).read_text())


def positions(coordinates):
    if isinstance(coordinates[0], (int, float)):
        yield coordinates
    else:
        for child in coordinates:
            yield from positions(child)


def reaches(feature, bounds):
    """True when the area's box and the [west, south, east, north] bounds share a point."""
    xs, ys = zip(*(p[:2] for p in positions(feature['geometry']['coordinates'])))
    west, south, east, north = bounds
    return min(xs) <= east and max(xs) >= west and min(ys) <= north and max(ys) >= south


@pytest.mark.parametrize('region_id', REGIONS)
def test_saved_closed_areas_lie_in_their_region(region_id):
    region = read(f'regions/{region_id}/region.json')
    path = region['assets']['protected_areas']
    snapshot = read(f'dist/{path}')
    bounds = region['mpa']['bounds']
    away = [f['properties']['NAME'] for f in snapshot['features'] if not reaches(f, bounds)]
    assert away == [], f'{region_id} names {path}, whose areas lie outside mpa.bounds {bounds}'
    assert any(reaches(f, region['bounds']) for f in snapshot['features']), f'{region_id}: no saved area lies in its bounds'


@pytest.mark.parametrize('region_id', REGIONS)
def test_saved_closed_areas_were_asked_for_the_whole_region(region_id):
    region = read(f'regions/{region_id}/region.json')
    sources = {s['id']: s for s in read('catalog/sources.json')['sources']}
    result = assess_snapshot_binding(region, read(f'dist/{region["assets"]["protected_areas"]}'), sources)
    assert result.covered, f'{region_id}: {result.reason}'


@pytest.mark.parametrize('region_id', REGIONS)
def test_region_binds_official_federal_geometry(region_id):
    region = read(f'regions/{region_id}/region.json')
    if region['status'] == 'draft':
        return
    # The shared NOAA capture covers every region, including points near a
    # region seam. This also prevents an overlapping region from losing its
    # offline binding even if the live feed is still available in CI.
    path = 'data/noaa-federal-areas.json'
    assert region['assets'].get('federal_groundfish') == path
    assert read(f'dist/regions/{region_id}/region.json')['assets'].get('federal_groundfish') == path
    assert read(f'dist/regions/{region_id}/manifest.json')['assets']['federal_groundfish']['path'] == path
