"""Contract: keep NOAA's edge cells despite roundoff, but reject the next cell."""

import struct
import unittest

from skippercast.pipeline import habitat_dynamics as hd

# Regional request bboxes (west, south, east, north); no provider fetch needed.
BOUNDS = {
    'big-sur-coast': (-122.2, 35.9, -121.45, 36.3),
    'bodega-point-reyes': (-123.7, 37.95, -122.7, 38.5),
    'cambria-san-simeon': (-121.95, 35.45, -120.95, 35.66),
    'crescent-city': (-124.75, 41.55, -124.05, 42.0),
    'fort-bragg-point-arena': (-124.4, 38.958333333333336, -123.25, 39.45),
    'humboldt-bay-cape-mendocino': (-124.8, 40.166666666666664, -123.9, 40.95),
    'monterey-point-sur': (-122.35, 36.3, -121.65, 36.625),
    'morro-bay': (-121.95, 34.95, -120.55, 35.85),
    'point-arena-bodega': (-124.2, 38.4, -122.85, 39.0),
    'point-arguello-conception': (-121.25, 34.45, -120.35, 35.07),
    'point-reyes-pigeon': (-123.3, 37.18333333333333, -122.28, 37.95),
    'santa-cruz-monterey-bay': (-122.75, 36.6, -121.6, 37.18333333333333),
    'shelter-cove-north-mendocino': (-124.8, 39.45, -123.6, 40.166666666666664),
    'south-big-sur-san-simeon': (-122.0, 35.66, -121.2, 35.9),
    'southern-california': (-121, 32.5, -117.05, 34.45),
    'trinidad-klamath': (-124.6, 40.95, -124.0, 41.55),
}
ROUNDOFF_REGIONS = ('big-sur-coast', 'trinidad-klamath')
WATER = {'analysed_sst': 14.0, 'analysis_error': 0.3, 'mask': 1}


def f32(value):
    return struct.unpack('f', struct.pack('f', value))[0]


def axis_subset(start, size, low, high):
    # THREDDS regular-axis lookup uses float32 endpoints to derive the spacing.
    first, last = f32(start), f32(-start)
    step = (last - first) / (size - 1)
    edge = first - step / 2
    return [f32(round(start + 0.05 * i, 3))
            for i in range(int((low - edge) / step), int((high - edge) / step) + 1)]


def subset(bounds):
    west, south, east, north = bounds
    return axis_subset(-89.975, 3600, south, north), axis_subset(-179.975, 7200, west, east)


def build(bounds, *, extra=None, native=False, resolution=(.05, .05)):
    lats, lons = subset(bounds)
    samples = {(round(y, 5), round(x, 5)): WATER for y in lats for x in lons}
    if extra is not None:
        samples[extra] = WATER
    kwargs = {'native_axes': {
        name: ('float32', min(axis), max(axis), len(axis))
        for name, axis in (('lat', lats), ('lon', lons))
    }} if native else {}
    return hd._satellite_layer(samples, resolution, {'2026-11-28T12:00:00Z'},
                               'https://example.test/index.json', 'fixture.nc',
                               {'attrs': {'NC_GLOBAL': {}}}, 'sst', bounds, **kwargs)


class ExtentGuardTests(unittest.TestCase):
    def test_all_16_subsets_keep_every_cell(self):
        for region, bounds in BOUNDS.items():
            with self.subTest(region=region):
                lats, lons = subset(bounds)
                layer = build(bounds)
                count = len(lats) * len(lons)
                self.assertEqual((layer['valid_cells'], layer['total_cells']), (count, count))

    def test_roundoff_regions_keep_north_edge(self):
        for region in ROUNDOFF_REGIONS:
            with self.subTest(region=region):
                bounds = BOUNDS[region]
                cells = build(bounds)['frames'][0]['cells']
                self.assertAlmostEqual(max(c[0] for c in cells) - bounds[3], .025)

    def test_roundoff_regions_keep_east_edge(self):
        for region in ROUNDOFF_REGIONS:
            with self.subTest(region=region):
                bounds = BOUNDS[region]
                cells = build(bounds)['frames'][0]['cells']
                self.assertAlmostEqual(max(c[1] for c in cells) - bounds[2], .025)

    def test_previously_working_region_still_keeps_north_edge(self):
        bounds = BOUNDS['morro-bay']
        cells = build(bounds)['frames'][0]['cells']
        self.assertAlmostEqual(max(c[0] for c in cells) - bounds[3], .025)

    def test_next_cell_is_refused_with_native_axis_diagnostics(self):
        with self.assertRaises(ValueError) as raised:
            build(BOUNDS['big-sur-coast'], extra=(36.375, -122.175), native=True)
        message = str(raised.exception)
        for part in ('lat=36.375', 'north=36.3', 'tolerance=', 'native lat float32',
                     '35.924999..36.325001', 'n_lat=9', 'native lon float32', 'n_lon=16'):
            self.assertIn(part, message)

    def test_other_edges_still_reject_outside_cells(self):
        bounds = BOUNDS['morro-bay']
        west, south, east, _ = bounds
        for edge, cell in (('south', (south - .075, -121.0)),
                           ('west', (35.0, west - .075)), ('east', (35.0, east + .075))):
            with self.subTest(edge=edge), self.assertRaisesRegex(ValueError, rf'{edge}='):
                build(bounds, extra=cell)

    def test_longitude_uses_its_own_grid_spacing(self):
        bounds = BOUNDS['morro-bay']
        layer = build(bounds, extra=(35.0, -120.51), resolution=(.05, .08))
        self.assertTrue(any(cell[:2] == [35.0, -120.51] for cell in layer['frames'][0]['cells']))
        with self.assertRaisesRegex(ValueError, 'east='):
            build(bounds, extra=(35.0, -120.5), resolution=(.05, .08))
