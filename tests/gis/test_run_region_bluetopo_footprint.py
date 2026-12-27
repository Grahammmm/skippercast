"""The BlueTopo hold counts only originals that reach the region (AGE-828).

select refuses a three-band original before it looks at where it lies, so an out-of-region tile with no
normalized twin is recorded like a missing one. Real select output, then the run_region check on it.
"""
import numpy as np
import rasterio
from rasterio.transform import from_origin

from scripts.relief import run_region as RR
from tests.gis.test_relief_select import CRS, fixture, main, put, read, registry_row, row_for


def bluetopo(path, west):
    """A raw three-band tile with its top left corner at (west, 3910000)."""
    with rasterio.open(path, 'w', driver='GTiff', count=3, width=2, height=2, dtype='float32', crs=CRS,
                       transform=from_origin(west, 3910000, 1, 1)) as ds:
        ds.write(np.full((3, 2, 2), -5, dtype='float32'))
    lon, lat = rasterio.warp.transform(CRS, 'EPSG:4326', [west, west + 2], [3909998, 3910000])
    return path, [lon[0], lat[0], lon[1], lat[1]]


def test_only_originals_that_reach_the_region_hold_the_run(tmp_path):
    region, _cache, argv = fixture(tmp_path)
    inside, inside_box = bluetopo(tmp_path / 'inside.tif', 680000)
    far, far_box = bluetopo(tmp_path / 'far.tif', 690000)
    rows = [row_for(inside, 'noaa-bluetopo', bounds_wgs84=inside_box),
            row_for(far, 'noaa-bluetopo', bounds_wgs84=far_box)]
    rows[1]['id'] = 'noaa-bluetopo'
    put(region / 'census.json', {'summary': {'region': region.name}, 'files': rows})
    put(tmp_path / 'registry.json', {'sources': [registry_row('noaa-bluetopo')]})

    assert main(argv) == 0
    reports = read(region / 'select' / 'selection.json')['files']
    assert [report['reason'] for report in reports] == [RR.NO_TWIN_SKIPS[0]] * 2  # the select reason is the same
    cfg = RR.Config(region_py=tmp_path / 'region.py')
    select_argv = argv[argv.index('--region-config'):]
    held = RR.unnormalized_bluetopo(cfg, region.parent, region.name, '/norm', select_argv)
    assert f'select skipped 1 BlueTopo originals that have no normalized twin in /norm (first {inside})' in str(held)

    put(region / 'census.json', {'summary': {'region': region.name}, 'files': rows[1:]})
    assert main(argv) == 0
    assert RR.unnormalized_bluetopo(cfg, region.parent, region.name, '/norm', select_argv) is None
    # Without a readable region box or a recorded footprint nothing proves the tile is outside: hold.
    assert RR.unnormalized_bluetopo(cfg, region.parent, region.name, '/norm')
    del rows[1]['bounds_wgs84']
    put(region / 'census.json', {'summary': {'region': region.name}, 'files': rows[1:]})
    assert RR.unnormalized_bluetopo(cfg, region.parent, region.name, '/norm', select_argv)
