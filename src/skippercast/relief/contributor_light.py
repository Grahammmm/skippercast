"""Find repeated offsets at BlueTopo contributor boundaries for overview lighting only.

Band 3 is categorical, local to a file. Its values say nothing about survey quality,
support, depth or the source to select. Never use them to create or displace a sample.
"""
from pathlib import Path

from skippercast.relief import mosaic, receipts

PRODUCT = 'noaa-bluetopo'
MIN_CONTACTS = 32


def _original(path):
    from skippercast.relief.select import local_path

    try:
        return local_path(path)
    except ValueError as exc:
        raise receipts.ReceiptError(str(exc)) from exc


def inputs(ctx):
    """Bind only selected public originals, the winner grid and its source-code table."""
    selected = mosaic.selected(ctx, 'selection.json')
    root = ctx.region.dir / 'mosaic/public'
    table, grid = [mosaic.upstream_file(ctx, 'mosaic.public', root / name)
                   for name in ('manifest.json', 'contributor.tif')]
    refs = [receipts.Input(selected, 'selection'), receipts.Input(table, 'mosaic-manifest'),
            receipts.Input(grid, 'contributor')]
    pins = {row['path']: row['sha256'] for row in ctx.upstream['select']['inputs'] if row['role'] == 'original'}
    included = {r['id']: r for r in mosaic.read_json(selected)['files'] if r['decision'] == 'included'}
    rows = mosaic.read_json(table)['sources']
    if sorted(row['code'] for row in rows) != list(range(1, len(rows) + 1)):
        raise receipts.ReceiptError('invalid mosaic contributor codes')
    files = {}
    for row in rows:
        if row['source_id'] != PRODUCT:
            continue
        ident = row['id']
        choice = included.get(ident, {})
        path = choice.get('path')
        if (row['rights_class'] != 'public' or choice.get('rights_class') != 'public'
                or choice.get('source_id') != PRODUCT or not isinstance(path, str) or path not in pins
                or ident != f'{PRODUCT}-{receipts.sha256_bytes(path.encode())[:16]}'
                or not Path(path).is_absolute() or _original(path) != Path(path)):
            raise receipts.ReceiptError('expected a pinned public BlueTopo original')
        refs.append(receipts.Input(path, f'lighting:{ident}'))
        files[row['code']] = (path, pins[path], row['resolution_m'])
    return refs, (grid, len(rows), files)


def _contacts(z, ids):
    """Two consecutive water observations per side. Subtract the local planar slope
    and orient every residual from the lower identifier to the higher identifier."""
    import numpy as np

    left, right = ids[1:-2], ids[2:-1]
    use = ((ids[:-3] == left) & (left > 0) & (left != right) & (right > 0) & (right == ids[3:]))
    a, b = left[use], right[use]
    key = (np.minimum(a, b).astype('uint64') << 24) | np.maximum(a, b).astype('uint64')
    x, y = z[1:-2][use], z[2:-1][use]
    before, after = x - z[:-3][use], z[3:][use] - y
    residual = (y - x - .5 * (before + after)) * np.where(b > a, 1, -1)
    return key, residual, .5 * (abs(before) + abs(after))


def offsets(z, ids):
    """Use only unanimous steps whose middle half lies outside typical local relief.
    This is deliberately conservative. A change of identifier alone is insufficient."""
    import numpy as np

    key, residual, scale = [np.concatenate(items) for items in
                            zip(_contacts(z, ids), _contacts(z.T, ids.T), strict=True)]
    pairs, counts = np.unique(key, return_counts=True)
    for pair in pairs[counts >= MIN_CONTACTS]:
        use = key == pair
        steps = residual[use]
        if not ((steps > 0).all() or (steps < 0).all()):
            continue
        if np.quantile(abs(steps), .25) > np.quantile(scale[use], .75):
            yield int(pair) >> 24, int(pair) & (2**24 - 1)


def _labels(original, ds, window, water):
    """Read exactly the attested TIFF, without external masks, metadata or overviews."""
    import numpy as np
    import rasterio
    from rasterio.io import MemoryFile
    from rasterio.warp import Resampling, reproject

    path, pin, cell = original
    raw = _original(path).read_bytes()
    if receipts.sha256_bytes(raw) != pin:
        raise receipts.ReceiptError('BlueTopo original changed after selection')
    ids = np.full(water.shape, np.nan, dtype='float32')
    with MemoryFile(raw) as mem, mem.open(driver='GTiff', GEOREF_SOURCES='INTERNAL') as src:
        if (src.driver != 'GTiff' or src.count != 3 or src.descriptions[2] != 'Contributor'
                or src.dtypes[2] != 'float32' or src.crs is None or src.res != (cell, cell)):
            raise receipts.ReceiptError('expected a BlueTopo contributor band on its original grid')
        # Use NaN so GDAL cannot turn a valid zero ID into a small positive value.
        reproject(rasterio.band(src, 3), ids, dst_transform=ds.window_transform(window), dst_crs=ds.crs,
                  dst_nodata=np.nan, resampling=Resampling.nearest, tolerance=0)
    known = water & np.isfinite(ids) & (ids > 0) & (ids < 2**24) & (np.floor(ids) == ids)
    return np.where(known, ids, 0).astype('uint32')


def build(ds, sources):
    """Make the lighting mask once in the overview worker, never in a native worker."""
    import numpy as np
    import rasterio
    from rasterio.windows import Window
    from scipy.ndimage import find_objects

    grid, count, files = sources
    with rasterio.open(grid) as src:
        if (src.count != 1 or src.crs != ds.crs or src.transform != ds.transform or src.shape != ds.shape
                or np.dtype(src.dtypes[0]).kind != 'u'):
            raise receipts.ReceiptError('mosaic contributor grid does not match the elevation')
        codes = src.read(1)
    if codes.max() > count:
        raise receipts.ReceiptError('mosaic contributor missing from the manifest')
    boxes = find_objects(codes)
    labels = np.zeros(ds.shape, dtype='uint32')
    links = []
    next_id = 1
    for code, original in files.items():
        # Coarser grids may repeat a single observation on opposite sides of a slope control.
        if original[2] > ds.res[0] or code > len(boxes) or boxes[code - 1] is None:
            continue
        box = boxes[code - 1]
        window = Window.from_slices(*box)
        z = ds.read(1, window=window, masked=True).filled(np.nan)
        ids = _labels(original, ds, window, (codes[box] == code) & np.isfinite(z) & (z < 0))
        # Even identical numeric codes from two files must never compare equal.
        remap = {}
        for left, right in offsets(z, ids):
            for key in (left, right):
                if key not in remap:
                    labels[box][ids == key] = next_id
                    remap[key] = next_id
                    next_id += 1
            links.append((remap[left] << 32) | remap[right])
            links.append((remap[right] << 32) | remap[left])
    return (labels, np.asarray(links, dtype='uint64')) if links else None
