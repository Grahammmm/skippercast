"""R2 for one bounded window of a large single-resolution grid.

    region.py normalize-window --source ORIGINAL --bounds W S E N --region ID --out OUT

Reads only the whole native cells of the original that cover the WGS84 bounds
(normally the region's ``bounds``) and writes the same ``sc-relief-normalized/1``
twin as ``normalize`` under the original's SHA-256. The window must still fit
``normalize.MAX_CELLS``: the limit is not raised. The sidecar records the clip
bounds, the native window and the source grid. ``select`` serves a region from a
whole-source twin when one exists (as before), else only from a windowed twin
that holds the region's own native window of that original (``covers``), so one
original can carry a clip per region and a clip is never used as if complete.

Single-resolution GeoTIFF and BAG only; a variable-resolution BAG is refused (use
``normalize``). Values, units, datum, value convention, support classes and the
ignored uncertainty band follow ``normalize`` exactly. A support adapter that reads
per-cell evidence must align with the window; the current adapters refuse a grid
they cannot align rather than certify it. This is a separate stage so that the
``normalize`` code digest, and every twin already in the cache, stay unchanged.
"""
from contextlib import nullcontext
from dataclasses import replace
import argparse
import math
import os
from pathlib import Path

import numpy as np
import rasterio
from pyproj import CRS
from rasterio import Affine
from rasterio.warp import transform_bounds
from rasterio.windows import Window, from_bounds
from rasterio.windows import bounds as window_bounds

from . import normalize as raster
from . import receipts

STAGE = 'normalize_window'


def parse_bounds(bounds):
    """``(west, south, east, north)`` in WGS84 degrees, or the same as a comma-separated string."""
    try:
        values = tuple(float(v) for v in (bounds.split(',') if isinstance(bounds, str) else bounds))
    except (TypeError, ValueError):
        values = ()
    if (len(values) != 4 or not all(math.isfinite(v) for v in values)
            or not -180 <= values[0] < values[2] <= 180 or not -90 <= values[1] < values[3] <= 90):
        raise ValueError('bounds must be west,south,east,north in WGS84 degrees')
    return values


def cells_within(transform, width, height, crs, bounds):
    """Whole source cells covering the WGS84 bounds, clipped to the source; None if they miss it."""
    t = transform
    if t.b or t.d or t.a <= 0 or t.e >= 0:
        raise ValueError('a windowed read needs a north-up source grid')
    west, south, east, north = transform_bounds('EPSG:4326', crs, *bounds, densify_pts=21)
    w = from_bounds(west, south, east, north, t)
    col0 = max(0, math.floor(w.col_off + 1e-9))
    row0 = max(0, math.floor(w.row_off + 1e-9))
    col1 = min(width, math.ceil(w.col_off + w.width - 1e-9))
    row1 = min(height, math.ceil(w.row_off + w.height - 1e-9))
    if col1 <= col0 or row1 <= row0:
        return None
    return Window(col0, row0, col1 - col0, row1 - row0)


def native_window(ds, crs, bounds):
    window = cells_within(ds.transform, ds.width, ds.height, crs, bounds)
    if window is None:
        raise ValueError('clip bounds do not overlap the source')
    return window


def covers(sidecar, bounds):
    """Does this twin hold every source cell inside the WGS84 bounds?

    A twin without ``source_window`` is a whole-source twin. A windowed twin covers a region
    only when the region's own native window of the same original lies inside its window, so
    another region's clip is never selected as if it were complete.
    """
    window = sidecar.get('source_window')
    if window is None:
        return True
    try:
        height, width = sidecar['source_shape']
        crs = raster.horizontal(CRS.from_user_input(sidecar['source_crs']))
        need = cells_within(Affine(*sidecar['source_transform']), width, height, crs, parse_bounds(bounds))
        have = Window(window['col_off'], window['row_off'], window['width'], window['height'])
    except (KeyError, TypeError, ValueError):
        return False
    if need is None:
        return True  # the region holds none of this original's cells; the selector skips it on overlap
    return (have.col_off <= need.col_off and need.col_off + need.width <= have.col_off + have.width
            and have.row_off <= need.row_off and need.row_off + need.height <= have.row_off + have.height)


def region_twins(sidecars, bounds):
    """The twins of one original that may serve a region: ``[(key, sidecar), ...]`` in, keys out.

    Whole-source twins keep their existing rule (exactly one is selectable). Without one, only
    windowed twins that cover the region count, and the smallest such window wins; equal
    smallest windows stay ambiguous for the selector to refuse.
    """
    whole = [key for key, side in sidecars if not isinstance(side, dict) or 'source_window' not in side]
    if whole:
        return whole
    fit = [(side['source_window']['width'] * side['source_window']['height'], key)
           for key, side in sidecars if covers(side, bounds)]
    return [key for size, key in fit if size == min(size for size, _ in fit)]


def write_windowed(source, output, params, source_sha, code_digest, adapter, evidence, footprints):
    if source.suffix.lower() == '.bag':
        import h5py
        container = h5py.File(source, 'r')
    else:
        container = nullcontext()
    with container as hdf, rasterio.Env(GDAL_PAM_ENABLED='NO', PROJ_NETWORK='OFF'):
        options = {'MODE': 'LOW_RES_GRID'} if hdf is not None else {'GEOREF_SOURCES': 'INTERNAL'}
        with rasterio.open(source, **options) as ds:
            if ds.driver != ('BAG' if hdf is not None else 'GTiff') or not ds.crs or not ds.count:
                raise ValueError('expected a georeferenced local GeoTIFF or BAG')
            blue = params['family'] in {'bluetopo', 'nbs_bluetopo'}
            if (blue and (ds.driver != 'GTiff' or ds.count != 3)) or (not blue and ds.driver == 'GTiff' and ds.count != 1):
                raise ValueError('expected a one-band DEM or a three-band BlueTopo source')
            bag = hdf['BAG_root'] if hdf is not None else None
            if bag is not None and 'varres_refinements' in bag and bag['varres_refinements'].size > 0:
                raise ValueError('variable-resolution BAG has no single native window; use normalize')
            original = CRS.from_user_input(ds.crs)
            src_crs = raster.horizontal(original)
            window = native_window(ds, src_crs, params['clip_bounds_wgs84'])
            if window.width * window.height > raster.MAX_CELLS:
                raise ValueError('clipped window exceeds the cell limit')
            native = ds.window_transform(window)
            dest = raster.target_crs(src_crs, window_bounds(window, ds.transform))
            meta = raster.semantics(ds, original, params['source_value_convention'])
            raw = ds.read(1, window=window)
            valid = (ds.read_masks(1, window=window) != 0) & np.isfinite(raw)
            if ds.nodatavals[0] is not None:
                valid &= raw != ds.nodatavals[0]
            grid = raster.make_grid(raw, valid, native, src_crs, meta, ds.scales[0], ds.offsets[0])
            resolution = raster.spacing(grid, dest)
            transform, shape = raster.layout([grid], dest, resolution)
            support_in = raster.classify(ds, grid, adapter, evidence, params['label'],
                                         raster.read_footprints(footprints))
            data, support = raster.warp(grid, support_in, transform, shape, dest)
            ignored = [dict(band=i, role=role, description=ds.descriptions[i - 1])
                       for i, role in ([(2, 'uncertainty'), (3, 'contributor')] if blue else
                                       ([(2, 'uncertainty')] if ds.driver == 'BAG' and ds.count >= 2 else []))]
            sidecar = dict(schema='sc-relief-normalized/1', original_sha256=source_sha, params=params,
                           normalizer_digest=code_digest, source_crs=original.to_wkt(),
                           source_transform=list(ds.transform)[:6], source_shape=[ds.height, ds.width],
                           source_window=dict(col_off=int(window.col_off), row_off=int(window.row_off),
                                              width=int(window.width), height=int(window.height)),
                           clip_bounds_wgs84=list(params['clip_bounds_wgs84']),
                           source_band=1, ignored_bands=ignored,
                           source_scale=ds.scales[0], source_offset=ds.offsets[0], variable_resolution_bag=False,
                           crs=dest.to_string(), transform=list(transform)[:6], shape=list(shape),
                           resolution_m=resolution, units='m', value_convention=raster.VALUE_UP, **meta)
    raster.write_cog(output / 'grid.tif', data, dest, transform, float(raster.NODATA),
                     dict(vertical_datum=meta['vertical_datum'], value_convention=raster.VALUE_UP))
    raster.write_cog(output / 'support.tif', support, dest, transform, 0, {})
    sidecar['outputs'] = {name: receipts.sha256_file(output / name) for name in ('grid.tif', 'support.tif')}
    receipts.write_json_atomic(output / 'sidecar.json', sidecar)


def normalize_window(source, cache, bounds, *, family='dem', convention=None, label=None, footprints=None,
                     evidence=(), region=None):
    """Return the shared-cache StageRun result; optionally bind it to a regional receipt."""
    bounds = parse_bounds(bounds)
    source = Path(source).expanduser().resolve(strict=True)
    if not source.is_file() or source.suffix.lower() not in {'.tif', '.tiff', '.bag'}:
        raise ValueError('source must be a local TIFF or BAG file')
    if label is not None and label not in raster.LOWER:
        raise ValueError('unknown source provenance label')
    evidence = tuple(Path(p).expanduser().resolve() for p in evidence)
    footprints = Path(footprints).expanduser().resolve() if footprints else None
    mask = Path(str(source) + '.msk')
    files = [(source, 'source')]
    if mask.is_file():
        files.append((mask, 'source-mask'))
    if footprints:
        files.append((footprints, 'footprints'))
    files.extend((p, 'support-evidence') for p in evidence)
    adapter, adapter_record, adapter_pins = raster.adapter_for(family)
    stats = [raster.fingerprint(p) if p.is_file() else None for p, _ in files]
    pins = [receipts.sha256_file(p) if stat is not None else None for (p, _), stat in zip(files, stats)]
    source_sha = pins[0]
    if source_sha is None:
        raise ValueError('the original source disappeared before hashing')
    code = receipts.stage_digest([('normalize.py', Path(raster.__file__)), ('normalize_window.py', Path(__file__))])
    params = dict(family=family, label=label, source_value_convention=convention, adapter=adapter_record,
                  dependencies=[dict(role=role, sha256=sha) for (_, role), sha in zip(files[1:], pins[1:])],
                  clip_bounds_wgs84=list(bounds), gdal=rasterio.__gdal_version__)
    key = receipts.sha256_bytes(receipts.canonical(dict(code=code, params=params)))
    cache = Path(cache).expanduser().resolve()
    target = cache / source_sha / key
    shared = receipts.Region(cache / '_receipts' / key, source_sha)

    def produce(output):
        if any(sha is None for sha in pins):
            raise receipts.Held('declared normalization evidence is missing')
        write_windowed(source, output, params, source_sha, code, adapter, evidence, footprints)
        if any(raster.fingerprint(p) != old for (p, _), old in zip(files, stats)) or (
               mask.is_file() != any(role == 'source-mask' for _, role in files)):
            raise ValueError('source or evidence changed during normalization')

    inputs = [receipts.Input(p, role) for (p, role), sha in zip(files, pins) if sha is not None]
    inputs.extend(receipts.Input(p, 'support-adapter-code') for p in adapter_pins)
    plan = receipts.Plan(inputs=inputs, params=dict(params, source_sha256=source_sha))
    run = receipts.StageRun(region=shared, stage=STAGE, build=produce, code_digest=code,
                            plan=plan, target=str(target))
    regional_path = region.receipt_path(STAGE) if region else None
    with receipts._flock(regional_path.with_suffix('.lock')) if regional_path else nullcontext(True) as acquired:
        if not acquired:
            return receipts.Result('busy', STAGE, None, None, 'region normalization is running',
                                   shared.receipt_path(STAGE))
        result = receipts.run_stage(run)
        if region and regional_path and result.state != 'busy':
            doc = receipts.read_receipt(shared.receipt_path(STAGE))
            if doc and doc['generation'] == result.generation:
                doc.pop('generation_history', None)
                doc.update(region=region.id, inputs=[dict(row, path=region.record(shared.resolve(row['path'])))
                                                     for row in doc['inputs']])
                receipts.write_json_atomic(regional_path, doc)
                return replace(result, receipt=regional_path)
        return result


def main(argv=None):
    parser = argparse.ArgumentParser(prog='region.py normalize-window', description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--bounds', required=True, nargs=4, type=float, metavar=('W', 'S', 'E', 'N'),
                        help='WGS84 degrees, e.g. the region.json bounds')
    parser.add_argument('--family', default='dem', help='inventory family key, e.g. NOAA NOS BAG survey')
    parser.add_argument('--region', required=True)
    parser.add_argument('--out', default=os.environ.get('SC_RELIEF_OUT'), required=not os.environ.get('SC_RELIEF_OUT'))
    parser.add_argument('--cache', default=os.environ.get('SC_RELIEF_NORM',
                        '/mnt/agentorange-backup/seafloor-relief-cache/_norm'))
    parser.add_argument('--convention', choices=(raster.VALUE_UP, raster.VALUE_DOWN))
    parser.add_argument('--label', choices=raster.LOWER, help='provenance can only lower support')
    parser.add_argument('--footprints', type=Path, help='WGS84 GeoJSON with properties.label')
    parser.add_argument('--evidence', type=Path, action='append', default=[], help='adapter evidence input, repeatable')
    args = parser.parse_args(argv)
    try:
        region = receipts.Region(args.out, args.region)
        result = normalize_window(args.source, args.cache, args.bounds, family=args.family,
                                  convention=args.convention, label=args.label, footprints=args.footprints,
                                  evidence=args.evidence, region=region)
    except (OSError, ValueError) as exc:
        parser.exit(1, f'normalize-window: {exc}\n')
    print(result.line())
    return result.exit_code
