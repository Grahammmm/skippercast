"""A synthetic variable-resolution BAG for the relief tests."""
import h5py
import numpy as np

from tests.gis.test_regular_bag_native_window import OriginalBagWindowTests

NODATA = np.float32(1_000_000)
META = np.dtype([('index', '<u4'), ('dimensions_x', '<u4'), ('dimensions_y', '<u4'),
                 ('resolution_x', '<f4'), ('resolution_y', '<f4'),
                 ('sw_corner_x', '<f4'), ('sw_corner_y', '<f4')])
CELLS = np.dtype([('depth', '<f4'), ('depth_uncrt', '<f4')])
# Overview: 6x6 supergrids of 10 m, west edge 432000, south edge 3701940 (EPSG:26911).
# (row, col): (nx, ny, resolution, sw_corner_x, sw_corner_y). Storage order differs
# from (row, col) order on purpose.
SUPERGRIDS = {
    (0, 0): (4, 4, 2.0, 1.0, 1.0),   # 2 m, lattice phase 0
    (4, 2): (4, 3, 2.0, 1.0, 1.0),   # 2 m, same lattice as (0, 0)
    (0, 1): (3, 2, 3.0, 1.5, 2.0),   # 3 m class
    (2, 3): (4, 4, 2.0, 1.6, 1.0),   # 2 m, x phase 0.6 m off the first lattice
}
STORAGE = [(4, 2), (0, 0), (2, 3), (0, 1)]


def make_vr_bag(path, supergrids=SUPERGRIDS, *, padding=3):
    OriginalBagWindowTests._make_original_bag(path, spacing=10)
    meta = np.zeros((6, 6), dtype=META)
    meta['index'] = 0xFFFFFFFF
    parts, start = [], 0
    for key in [k for k in STORAGE if k in supergrids] + sorted(set(supergrids) - set(STORAGE)):
        nx, ny, res, sx, sy = supergrids[key]
        meta[key] = (start, nx, ny, res, res, sx, sy)
        cells = np.zeros(nx * ny, dtype=CELLS)
        cells['depth'] = -(100 + start + np.arange(nx * ny) * .25)
        cells['depth_uncrt'] = .5 + np.arange(nx * ny) * .01
        parts.append(cells)
        start += nx * ny
    records = np.concatenate(parts)
    records['depth'][1] = NODATA          # an empty refinement node stays empty
    records['depth_uncrt'][1] = NODATA
    records['depth'][5] = np.nan          # a NaN node passes through as a non-sounding
    pad = np.array([(NODATA, NODATA)] * padding, dtype=CELLS)
    with h5py.File(path, 'r+') as bag:
        root = bag['BAG_root']
        grids = root.create_dataset('varres_metadata', data=meta)
        resolutions = [v[2] for v in supergrids.values()]
        for axis in 'xy':
            grids.attrs['min_resolution_' + axis] = np.float32(min(resolutions))
            grids.attrs['max_resolution_' + axis] = np.float32(max(resolutions))
        root.create_dataset('varres_refinements', data=np.concatenate([records, pad])[None, :])
        root.create_dataset('varres_tracking_list', shape=(0,), maxshape=(None,),
                            dtype=[('row', '<u4'), ('col', '<u4'), ('depth', '<f4')])
