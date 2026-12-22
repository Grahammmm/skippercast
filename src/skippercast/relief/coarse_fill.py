"""Drop CoNED water that is only a coarse grid resampled to 1 m, where a finer survey covers it.

Offshore, some southern CoNED tiles hold linear resamples of grids about 10 to 30 m apart
(AGE-7023: stripes on Channel Islands North, published as 1 m). CoNED sorts ahead of every
coarser source, so the survey that does resolve the bottom there never showed. ``select`` hands
later stages a copy of such a tile without those cells. A cell no finer source covers stays.
"""
import numpy as np
import rasterio
from rasterio.enums import MaskFlags, Resampling
from rasterio.vrt import WarpedVRT
from rasterio.warp import transform_bounds
from rasterio.windows import Window, bounds as window_bounds

from . import receipts

PRODUCT_PREFIX = 'usgs-coned-'
THINNED = 'usgs-coned-ca-8658'  # southern California: the only tiles the limits below were measured on
# Compiled grids are judged by their spacing alone, and NOAA's CUDEM interpolates its gaps: never a cover.
NOT_A_COVER = (PRODUCT_PREFIX, 'noaa-cudem-')
BLOCK = 32                 # cells; a block is judged as a whole
CHUNK = 64 * BLOCK
LINEAR_M = 1e-4            # |second difference| of a linear resample: float32 rounding only
# (a cover source this fine or finer, replaces blocks at least this linear). Measured bottom and
# land score under 0.05. A resample from s metres scores about (1 - 1/s) squared: 5 m 0.64,
# 10 m 0.81, 30 m 0.93. On the southern tiles almost no block lies between 0.7 and 0.8.
TIERS = ((8, 0.75), (16, 0.87))


def linearity(z):
    """``z`` (NaN = no data, sides whole multiples of BLOCK) -> per block, the share of straight cells.

    A measured bottom bends at almost every cell. A linear resample is straight along both axes
    except on the coarse grid's lines. A block less than half judged scores 0.
    """
    height, width = z.shape
    blocks = z.reshape(height // BLOCK, BLOCK, width // BLOCK, BLOCK).swapaxes(1, 2)
    along_x = np.abs(np.diff(blocks, 2, axis=3))[:, :, 1:-1, :]
    along_y = np.abs(np.diff(blocks, 2, axis=2))[:, :, :, 1:-1]
    judged = np.isfinite(along_x) & np.isfinite(along_y)
    linear = judged & (along_x <= LINEAR_M) & (along_y <= LINEAR_M)
    count = judged.sum(axis=(2, 3))
    return np.where(count >= (BLOCK - 2) ** 2 // 2, linear.sum(axis=(2, 3)) / np.maximum(count, 1), 0.0)


def _covered(window, grid, views):
    """Cells of ``window`` on ``grid`` where any of these cover sources has data."""
    out = np.zeros((window.height, window.width), dtype=bool)
    west, south, east, north = window_bounds(window, grid.transform)
    for extent, view in views:
        if extent[0] < east and west < extent[2] and extent[1] < north and south < extent[3]:
            out |= view.read_masks(1, window=window) != 0
    return out


def drop_fill(path, covers, target):
    """Write ``path`` to ``target`` without the resampled cells a finer cover has; return how many.

    ``covers`` is ``[(path, resolution_m), ...]``. Nothing is written when no cell goes.
    """
    with rasterio.open(path) as grid:
        nodata = grid.nodata
        if nodata is None:
            return 0
        handles, tiers = [], [[] for _ in TIERS]
        dropped, total = {}, 0
        try:
            for cover, resolution in covers:
                rank = next((i for i, (finest, _) in enumerate(TIERS) if resolution <= finest), None)
                if rank is None:
                    continue
                source = rasterio.open(cover)
                if MaskFlags.per_dataset in source.mask_flag_enums[0]:
                    source.close()  # the warp ignores that band beside nodata: its holes would read as data
                    continue
                view = WarpedVRT(source, crs=grid.crs, transform=grid.transform, width=grid.width,
                                 height=grid.height, resampling=Resampling.nearest)
                handles += [view, source]
                tiers[rank].append((transform_bounds(source.crs, grid.crs, *source.bounds), view))
            for row in range(0, grid.height, CHUNK) if handles else ():
                for col in range(0, grid.width, CHUNK):
                    window = Window(col, row, min(CHUNK, grid.width - col), min(CHUNK, grid.height - row))
                    z = grid.read(1, window=window, masked=True).astype('float64').filled(np.nan)
                    pad = [(0, -size % BLOCK) for size in z.shape]
                    score = linearity(np.pad(z, pad, constant_values=np.nan))
                    cells = np.zeros(z.shape, dtype=bool)
                    for (_, least), views in zip(TIERS, tiers):
                        flagged = score >= least
                        if views and flagged.any():
                            flagged = flagged.repeat(BLOCK, 0).repeat(BLOCK, 1)[:z.shape[0], :z.shape[1]]
                            cells |= flagged & _covered(window, grid, views)
                    cells &= np.isfinite(z)
                    if cells.any():
                        dropped[window] = np.packbits(cells)
                        total += int(cells.sum())
        finally:
            for handle in handles:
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
                    values = grid.read(1, window=window, masked=True).filled(nodata)  # keeps a mask band's holes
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
    others = [(row['path'], row['resolution_m']) for row in sources
              if not row['source_id'].startswith(NOT_A_COVER)]
    dropped = {}
    for row in sources:
        if not (row['source_id'] == THINNED and row['support_path'] is None):
            continue
        name = f"coarse-fill/{row['id']}.tif"
        count = drop_fill(row['path'], others, output / name)
        if count:
            row.update(original_sha256=row['sha256'], path=str(final / name),
                       sha256=receipts.sha256_file(output / name))
            dropped[row['id']] = count
    return dropped
