"""Drop CoNED water that is only a coarse grid resampled to 1 m, where a finer survey covers it.

Offshore, some southern CoNED tiles hold a linear resample of a grid tens of metres apart
(AGE-7023: 30 m stripes on Channel Islands North, published as 1 m). CoNED sorts ahead of every
coarser source, so the survey that does resolve the bottom there never showed. ``select`` hands
later stages a copy of such a tile without those cells. A cell no other source covers stays.
"""
import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.vrt import WarpedVRT
from rasterio.warp import transform_bounds
from rasterio.windows import Window, bounds as window_bounds

from . import receipts

PRODUCT_PREFIX = 'usgs-coned-'
BLOCK = 32                 # cells; a block is judged as a whole
CHUNK = 64 * BLOCK
LINEAR_M = 1e-4            # |second difference| of a linear resample: float32 rounding only
MIN_LINEAR = 0.85          # 30 m spacing gives 0.87 or more in a block, 10 m at most 0.81
FINER_BELOW_M = 30         # only a source finer than this replaces the fill


def linear_blocks(z):
    """``z`` (NaN = no data, sides whole multiples of BLOCK) -> True per block that is a coarse resample.

    A measured bottom bends at almost every cell. A linear resample is straight along both axes
    except on the coarse grid's lines, so nearly every cell has a zero second difference both ways.
    """
    height, width = z.shape
    blocks = z.reshape(height // BLOCK, BLOCK, width // BLOCK, BLOCK).swapaxes(1, 2)
    along_x = np.abs(np.diff(blocks, 2, axis=3))[:, :, 1:-1, :]
    along_y = np.abs(np.diff(blocks, 2, axis=2))[:, :, :, 1:-1]
    judged = np.isfinite(along_x) & np.isfinite(along_y)
    linear = judged & (along_x <= LINEAR_M) & (along_y <= LINEAR_M)
    count = judged.sum(axis=(2, 3))
    return (count >= (BLOCK - 2) ** 2 // 2) & (linear.sum(axis=(2, 3)) >= MIN_LINEAR * count)


def _covered(window, grid, covers):
    """Cells of ``window`` on ``grid`` where any cover source has data."""
    out = np.zeros((window.height, window.width), dtype=bool)
    west, south, east, north = window_bounds(window, grid.transform)
    for source, extent, view in covers:
        if extent[0] < east and west < extent[2] and extent[1] < north and south < extent[3]:
            out |= view.read_masks(1, window=window) != 0
    return out


def drop_fill(path, cover_paths, target):
    """Write ``path`` to ``target`` without the resampled cells a cover source has; return how many.

    Nothing is written when there are none.
    """
    with rasterio.open(path) as grid:
        nodata = grid.nodata
        if nodata is None:
            return 0
        sources = [rasterio.open(p) for p in cover_paths]
        views = [WarpedVRT(s, crs=grid.crs, transform=grid.transform, width=grid.width, height=grid.height,
                           resampling=Resampling.nearest) for s in sources]
        covers = [(s, transform_bounds(s.crs, grid.crs, *s.bounds), v) for s, v in zip(sources, views)]
        dropped, total = {}, 0
        try:
            for row in range(0, grid.height, CHUNK):
                for col in range(0, grid.width, CHUNK):
                    window = Window(col, row, min(CHUNK, grid.width - col), min(CHUNK, grid.height - row))
                    z = grid.read(1, window=window, masked=True).astype('float64').filled(np.nan)
                    pad = [(0, -size % BLOCK) for size in z.shape]
                    coarse = linear_blocks(np.pad(z, pad, constant_values=np.nan))
                    if not coarse.any():
                        continue
                    cells = coarse.repeat(BLOCK, 0).repeat(BLOCK, 1)[:z.shape[0], :z.shape[1]] & np.isfinite(z)
                    cells &= _covered(window, grid, covers)
                    if cells.any():
                        dropped[window] = np.packbits(cells)
                        total += int(cells.sum())
        finally:
            for handle in (*views, *sources):
                handle.close()
        if not total:
            return 0
        profile = dict(driver='GTiff', width=grid.width, height=grid.height, count=1, dtype=grid.dtypes[0],
                       crs=grid.crs, transform=grid.transform, nodata=nodata, tiled=True, blockxsize=512,
                       blockysize=512, compress='deflate', predictor=3 if grid.dtypes[0].startswith('float') else 2,
                       BIGTIFF='IF_SAFER')
        target.parent.mkdir(parents=True, exist_ok=True)
        with rasterio.open(target, 'w', **profile) as out:
            out.update_tags(**grid.tags())
            for row in range(0, grid.height, CHUNK):
                for col in range(0, grid.width, CHUNK):
                    window = Window(col, row, min(CHUNK, grid.width - col), min(CHUNK, grid.height - row))
                    values = grid.read(1, window=window)
                    if window in dropped:
                        cells = np.unpackbits(dropped[window], count=values.size).reshape(values.shape)
                        values[cells.astype(bool)] = nodata
                    out.write(values, 1, window=window)
            # The originals carry cubic overviews, and the mosaic reads them.
            out.build_overviews([2, 4, 8, 16, 32, 64], Resampling.cubic)
    return total


def replace(sources, output, final):
    """Point selected direct CoNED rows at a copy without the fill; return ``{row id: cells dropped}``.

    ``output`` is the stage's build folder and ``final`` the folder it becomes.
    """
    finer = [row['path'] for row in sources
             if not row['source_id'].startswith(PRODUCT_PREFIX) and row['resolution_m'] < FINER_BELOW_M]
    dropped = {}
    for row in sources:
        if not (finer and row['source_id'].startswith(PRODUCT_PREFIX) and row['support_path'] is None):
            continue
        name = f"coarse-fill/{row['id']}.tif"
        count = drop_fill(row['path'], finer, output / name)
        if count:
            row.update(original_sha256=row['sha256'], path=str(final / name),
                       sha256=receipts.sha256_file(output / name))
            dropped[row['id']] = count
    return dropped
