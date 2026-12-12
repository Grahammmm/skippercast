"""R5a: build the public relief archive and coverage sidecar."""
from concurrent.futures import ProcessPoolExecutor
from contextlib import ExitStack, contextmanager
from importlib.util import module_from_spec, spec_from_file_location
import math
from multiprocessing import get_context
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

from skippercast.paths import repo_root
from skippercast.relief import contributor_light, mosaic, receipts, render_config, tile_reuse
from skippercast.style import parity

SCOPES = ('public',)
UPSTREAM = ('select', 'mosaic:public')
# Give each layer its own atomic target so a rebuild never replaces sibling layers.
TARGET = 'layers/public/tiles'
SCRIPT = 'scripts/build_bathy_tiles.py'
CODE_FILES = (SCRIPT, 'skippercast.relief.mosaic', 'skippercast.relief.pmtiles_v3',
              'skippercast.relief.nearshore', 'skippercast.style', 'skippercast.style.parity',
              'skippercast.relief.render_config', 'skippercast.relief.contributor_light', 'skippercast.relief.select',
              'skippercast.relief.tile_reuse')
CHUNK = 512
# Native grids bake in parallel processes (one core each; a 1 m CoNED tile is ~1 h).
BAKE_WORKERS = 4
BAKE_WORKERS_ENV = 'SKIPPERCAST_RELIEF_BAKE_WORKERS'
VARIANT = 'medium'  # MB-01's fixed Deep ramp with medium relief
# AGE-2225 shore edge: with --water, a tile pixel's alpha is its fraction of the reviewed NOAA ocean
# polygon (SHORE_SAMPLES^2 samples), so the relief ends at the official shoreline with an anti-aliased
# edge instead of whole z15 cells. Up to SHORE_FILL_M (z<=15 only) from painted relief, water pixels
# take the nearest painted colour so no flat strip is left at the shore (display only, never support),
# but only where QA's land test reads water (mosaic water under the +3 m mask, or any pixel the NOAA
# ocean polygon touches), so the fill never paints land.
SHORE_SAMPLES = 4
SHORE_FILL_M = 30.0
# With --water, z14-15 pixels the native grids leave unpainted (intertidal flats above 0 m, native gaps)
# show the mosaic overview colour; native colour ramps into it over SHORE_BLEND_PX so no seam shows.
# Display only: survey support, coverage and certification still come from the native paint alone.
SHORE_BLEND_PX = 4
# The ocean polygon leaves out water the water stage could not connect to the open sea (bays behind mouth
# closures, harbours cut off by the region frame). So --water only acts within SHORE_BAND_M of NOAA ocean:
# farther pixels get no underlay and keep their alpha, exactly as without --water.
SHORE_BAND_M = 60.0
# The engine paints every cell >= 0 m as land, and the mosaic keeps cells up to +3 m (tidal flats,
# hydro-flattened harbour water). With --water, overview cells inside NOAA ocean get the engine's flat
# shallowest-water colour instead, so a basin NOAA calls water never reads as land (display only).
SHORE_FLATS = 'shallowest-water'


def elevation(ctx):
    return mosaic.upstream_file(ctx, 'mosaic.public', ctx.region.dir / 'mosaic/public/elevation.tif')


def add_arguments(parser):
    mosaic.add_region_config(parser)
    parser.add_argument('--reuse-tiles', nargs=2, metavar=('SIBLING', 'RECEIPT_SHA256'),
                        help='import a verified public bake with the same inputs from this fine sibling')
    parser.add_argument('--water', type=Path,
                        help='reviewed local WGS84 ocean-water GeoJSON; clips the relief at the NOAA shoreline')
    parser.add_argument('--bluetopo-lighting', action='store_true',
                        help='use file-local BlueTopo offsets for water lighting in the shaded overview')


def _water_arg(ctx):
    return getattr(ctx.args, 'water', None)


def read_water(path):
    """The ocean polygon of a reviewed WGS84 water GeoJSON, in EPSG:3857 and prepared."""
    import json

    import shapely
    from pyproj import Transformer
    from shapely.geometry import shape

    doc = json.loads(Path(path).read_text(encoding='utf-8'))
    parts = [shape(row['geometry']) for row in doc.get('features', []) if row.get('geometry')]
    water = shapely.union_all(parts) if parts else None
    if water is None or water.is_empty or water.geom_type not in ('Polygon', 'MultiPolygon'):
        raise receipts.ReceiptError('water GeoJSON has no ocean polygon')
    forward = Transformer.from_crs('EPSG:4326', 'EPSG:3857', always_xy=True)
    water = shapely.transform(water, forward.transform, interleaved=False)
    shapely.prepare(water)
    return water


def water_fraction(water, z, x, y, builder, samples=SHORE_SAMPLES):
    """Fraction of each tile pixel inside the ocean polygon, from samples x samples centre points."""
    import numpy as np
    import shapely
    from affine import Affine
    from rasterio.features import rasterize

    transform, _ = builder.tile_grid(z, x, y, pad=0)
    size = builder.TILE
    left, top = transform.c, transform.f
    tile = shapely.box(left, top + transform.e * size, left + transform.a * size, top)
    if water.contains(tile):
        return np.ones((size, size), dtype='float32')
    if not water.intersects(tile):
        return np.zeros((size, size), dtype='float32')
    part = shapely.clip_by_rect(water, *tile.bounds)
    fine = rasterize([part], out_shape=(size * samples, size * samples), transform=transform @ Affine.scale(1 / samples),
                     fill=0, default_value=1, dtype='uint8')
    return fine.reshape(size, samples, size, samples).mean(axis=(1, 3), dtype='float32')


def near_water(water, z, x, y, builder, band_px):
    """Tile pixels within band_px of the ocean polygon, measured on a padded window so tile edges agree."""
    import numpy as np
    import shapely
    from rasterio.features import rasterize
    from scipy.ndimage import distance_transform_edt

    transform, _ = builder.tile_grid(z, x, y, pad=band_px)
    size = builder.TILE + 2 * band_px
    left, top = transform.c, transform.f
    window = shapely.box(left, top + transform.e * size, left + transform.a * size, top)
    part = shapely.clip_by_rect(water, *window.bounds) if water.intersects(window) else None
    if part is None or part.is_empty:
        return np.zeros((builder.TILE, builder.TILE), dtype=bool)
    wet = rasterize([part], out_shape=(size, size), transform=transform, fill=0, default_value=1, dtype='uint8')
    if not wet.any():
        return np.zeros((builder.TILE, builder.TILE), dtype=bool)
    core = slice(band_px, band_px + builder.TILE)
    return distance_transform_edt(wet == 0)[core, core] <= band_px


def shore_edge(rgba, fraction, region=True, fill_px=0, near=True, evidence=True):
    """Alpha from the water fraction; colour for unpainted pixels within fill_px of painted relief.

    Outside ``near`` (farther than the shore band from NOAA ocean) pixels keep their alpha and get no fill.
    Fill pixels only show where ``evidence`` holds (water to QA's land test: mosaic water or NOAA ocean),
    so the fill never paints land or a pixel without land/water evidence.
    """
    import numpy as np
    from scipy.ndimage import distance_transform_edt

    painted = rgba[..., 3] != 0
    out = rgba.copy()
    if not painted.any():
        return out
    shown = painted
    if fill_px > 0 and not painted.all():
        dist, (iy, ix) = distance_transform_edt(~painted, return_indices=True)
        # Land pixels get colour too (alpha 0) so resampling never blends towards black at the shore.
        near_fill = ~painted & (dist <= fill_px) & region & near
        out[near_fill, :3] = rgba[iy[near_fill], ix[near_fill], :3]
        shown = painted | (near_fill & evidence)
    alpha = np.where(shown, np.rint(255 * np.clip(fraction, 0, 1)), 0).astype('uint8')
    keep = painted & ~np.asarray(near, dtype=bool)
    alpha[keep] = rgba[..., 3][keep]
    out[..., 3] = alpha
    return out


def underlay(rgba, bg, allowed, blend_px=SHORE_BLEND_PX):
    """Overview colour under unpainted pixels where allowed; painted colour ramps into it over blend_px."""
    import numpy as np
    from scipy.ndimage import distance_transform_edt

    painted = rgba[..., 3] != 0
    under = allowed & (bg[..., 3] != 0)
    fill = ~painted & under
    out = rgba.copy()
    if not fill.any():
        return out
    out[fill] = bg[fill]
    if painted.any() and blend_px > 0:
        weight = np.clip(distance_transform_edt(painted) / blend_px, 0, 1)
        ramp = painted & (weight < 1) & under
        w = weight[ramp][:, None]
        out[ramp, :3] = np.rint(w * rgba[ramp, :3] + (1 - w) * bg[ramp, :3]).astype('uint8')
    return out


def flat_water_rgb(baked, cell, shade_water=True):
    """The engine's colour for flat water at the shallowest depth (0 ft), as the overview bake paints it."""
    import numpy as np
    from skippercast.relief.nearshore import Nearshore, to_bytes

    size = 16
    image = Nearshore(np.full((size, size), -0.01), cell, (0, 0, size * cell, size * cell), baked)
    rgb = image.base('overview') if shade_water else image.depth_rgb()
    return to_bytes(rgb[size // 2, size // 2])


def water_flats(src, dst, flats, water, colour, rows=CHUNK * 4):
    """Copy the mosaic overview bake; painted ``flats`` cells (mosaic elevation >= 0 m, kept up to
    LAND_LIMIT_M and painted as land) that NOAA ocean touches get ``colour``. Returns the cells recoloured."""
    import numpy as np
    import rasterio
    import shapely
    from pyproj import Transformer
    from rasterio.features import rasterize
    from rasterio.windows import Window
    from rasterio.windows import bounds as window_bounds

    changed = 0
    with rasterio.open(src) as ds, rasterio.open(dst, 'w', **ds.profile) as out:
        if flats.shape != ds.shape:
            raise ValueError('flats mask must be on the overview grid')
        to_grid = Transformer.from_crs('EPSG:3857', ds.crs, always_xy=True)
        local = shapely.transform(water, to_grid.transform, interleaved=False)
        for top in range(0, ds.height, rows):
            window = Window(0, top, ds.width, min(rows, ds.height - top))
            rgba = ds.read(window=window)
            transform = ds.window_transform(window)
            cells = flats[top:top + window.height] & (rgba[3] != 0)
            part = shapely.clip_by_rect(local, *window_bounds(window, ds.transform)) if cells.any() else None
            if part is not None and not part.is_empty:
                wet = rasterize([part], out_shape=cells.shape, transform=transform, fill=0, default_value=1,
                                dtype='uint8', all_touched=True).astype(bool)
                cells &= wet
                rgba[:3, cells] = np.asarray(colour, dtype='uint8')[:, None]
                changed += int(cells.sum())
            out.write(rgba, window=window)
    return changed


def plan(ctx):
    native = mosaic.selected(ctx, 'native.json')
    inputs = [receipts.Input(mosaic.region_config(ctx), 'region'), receipts.Input(elevation(ctx), 'elevation'),
              receipts.Input(native, 'native')]
    inputs.extend(item for item, _ in mosaic.raster_refs(native, mosaic.read_json(native)))
    version, tokens = render_config.resolve_style(ctx.region.id)
    params = {'ramp': 'deep-fixed-v1', 'variant': VARIANT}
    sha = None
    if tokens is not None:
        params = {'engine': 'nearshore', 'baked': tokens.digest('baked')}
        index = mosaic.read_json(render_config.repo_root() / 'style/index.json')
        sha = index['versions'][version]['sha256']
    water = _water_arg(ctx)
    if water is not None:
        inputs.append(receipts.Input(water, 'water'))
        params = dict(params, shore={'samples': SHORE_SAMPLES, 'fill_m': SHORE_FILL_M, 'band_m': SHORE_BAND_M,
                                     'underlay': 'mosaic-overview', 'blend_px': SHORE_BLEND_PX, 'flats': SHORE_FLATS})
    ctx.lighting_sources = None
    if getattr(ctx.args, 'bluetopo_lighting', False):
        if tokens is None or water is None or ctx.region.id != 'trinidad-klamath':
            raise receipts.ReceiptError('BlueTopo lighting requires the Trinidad nearshore overview with water')
        extra, ctx.lighting_sources = contributor_light.inputs(ctx)
        inputs.extend(extra)
        params['lighting'] = 'bluetopo-contributor-offsets-v1'
    # Use the same verified tokens in build, even if the default moves after planning.
    ctx.tiles_style = (version, tokens, sha)
    planned = receipts.Plan(inputs, params)
    return tile_reuse.bind(ctx, planned) if getattr(ctx.args, 'reuse_tiles', None) else planned


def build(ctx, out):
    version, tokens, sha = ctx.tiles_style
    if tokens is None:
        return _legacy(ctx, out)
    from skippercast.relief.nearshore import ENGINE_EPOCH

    region = mosaic.read_json(mosaic.region_config(ctx))
    if region['id'] != ctx.region.id:
        raise receipts.ReceiptError('region config id differs from the requested region')
    native = mosaic.selected(ctx, 'native.json')
    rows = mosaic.read_json(native)
    mosaic.verify_rasters(mosaic.raster_refs(native, rows))
    water = read_water(_water_arg(ctx)) if _water_arg(ctx) is not None else None
    # run_stage holds the stage lock and has already bound all inputs, upstream
    # generations, code and parameters. Never resume from a filename alone.
    attempt = ctx.region.read(ctx.region.receipt_path('tiles', ctx.scope))
    if (not attempt or receipts.validate_receipt(attempt, ctx.region.id, 'tiles', ctx.scope)
            or attempt['status'] != 'failed' or attempt.get('error') != receipts.INTERRUPTED):
        raise receipts.ReceiptError('missing tiles attempt binding')
    if getattr(ctx.args, 'reuse_tiles', None):
        if ctx.reused[0]['metrics']['clip_bounds'] != region['bounds']:
            raise receipts.ReceiptError('tile reuse: clip bounds changed')
        return tile_reuse.retain(ctx, out, attempt)
    cells = _render(elevation(ctx), native, rows, region['bounds'], out, ctx.region.id, tokens.view('baked'),
                    water=water, generation=attempt['generation'], lighting_sources=ctx.lighting_sources)
    return {'clip_bounds': region['bounds'], 'clip_status': 'applied', 'cell_m_by_grid': cells,
            'style': {'built_with': version, 'sha256': sha, 'baked': tokens.digest('baked')},
            'engine_digest': parity.engine_digest(), 'engine_epoch': ENGINE_EPOCH,
            'runtime': parity.engine_runtime()}


def _legacy(ctx, out):
    if _water_arg(ctx) is not None:
        raise receipts.ReceiptError('--water needs the nearshore engine (a region style)')
    region = mosaic.read_json(mosaic.region_config(ctx))
    if region['id'] != ctx.region.id:
        raise receipts.ReceiptError('region config id differs from the requested region')
    native = mosaic.selected(ctx, 'native.json')
    rows = mosaic.read_json(native)
    mosaic.verify_rasters(mosaic.raster_refs(native, rows))
    help_text = mosaic.run_tool(SCRIPT, '--help', capture_output=True, text=True).stdout
    clip = '--clip-bounds' in help_text
    args = ['--source', elevation(ctx), '--output', out / 'relief.pmtiles', '--coverage-json', out / 'coverage.json',
            '--label', ctx.region.id, '--variant', VARIANT]
    if rows:  # The legacy reader rejects an empty list; the mosaic can supply background on its own.
        args.extend(('--native-manifest', native))
    if clip:
        args.extend(('--clip-bounds', *region['bounds']))
    else:
        # Before DL-3 the builder has no per-cell certification gate. Never request z16+ on it.
        args.extend(('--maxzoom', 15))
    mosaic.run_tool(SCRIPT, *args, cwd=native.parent)
    for filename in ('relief.pmtiles', 'coverage.json'):
        if not (out / filename).is_file():
            raise receipts.ReceiptError(f'tiles did not produce {filename}')
    return {'clip_bounds': region['bounds'] if clip else None,
            'clip_status': 'applied' if clip else 'builder has no --clip-bounds; capped at z15'}


def _builder():
    spec = spec_from_file_location('build_bathy_tiles', repo_root() / SCRIPT)
    if spec is None or spec.loader is None:
        raise receipts.ReceiptError('cannot load bathy tiles helper')
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _depth(ds, window, builder, *, native=False, detail=None):
    import numpy as np

    data = ds.read(1, window=window, masked=True).astype('float32').filled(np.nan)
    if detail is not None:
        data[(detail.read(1, window=window, masked=True).filled(0) != 3) | (data < -builder.DETAIL_M)] = np.nan
    if native:
        data = builder.mask_native(data)
        data[data == builder.NODATA] = np.nan
    else:
        data[(data > builder.LAND_LIMIT_M) | (data == builder.NODATA)] = np.nan
    data[~np.isfinite(data)] = np.nan
    return data


def _aligned_depth(ds, transform, crs, shape, builder, *, native, projections):
    import numpy as np
    from rasterio.transform import array_bounds
    from rasterio.warp import Resampling, reproject

    bounds = array_bounds(*shape, transform)
    window = builder.overlap_window(ds, bounds, crs, margin=2, projections=projections)
    if window is None:
        return None
    dest = np.full(shape, np.nan, dtype='float32')
    reproject(_depth(ds, window, builder, native=native), dest,
              src_transform=ds.window_transform(window), src_crs=ds.crs, src_nodata=np.nan,
              dst_transform=transform, dst_crs=crs, dst_nodata=np.nan,
              resampling=Resampling.bilinear, tolerance=0)
    return dest


def assemble_windows(ds, lower, baked, builder, *, native=False, detail=None, chunk=None, shade_water=True,
                     lighting=None):
    """Yield buffered engine windows and the original support mask of each output core."""
    import numpy as np
    from rasterio.transform import array_bounds
    from rasterio.windows import Window
    from skippercast.relief.nearshore import Nearshore

    engine = Nearshore
    if not shade_water:
        class UnshadedWater(Nearshore):
            def shade(self):
                # The inherited finish still shades land and handles nodata.
                return np.ones_like(self.filled)

        engine = UnshadedWater

    chunk = CHUNK if chunk is None else chunk
    cell = ds.res[0]
    halo = math.ceil((baked['shading']['tile_buffer_m'] + (builder.FEATHER_M if lower else 0)) / cell)
    for y in range(0, ds.height, chunk):
        for x in range(0, ds.width, chunk):
            w, h = min(chunk, ds.width - x), min(chunk, ds.height - y)
            l, t = max(x - halo, 0), max(y - halo, 0)
            r, b = min(x + w + halo, ds.width), min(y + h + halo, ds.height)
            window = Window(l, t, r - l, b - t)
            z = _depth(ds, window, builder, native=native, detail=detail)
            core = np.s_[y - t:y - t + h, x - l:x - l + w]
            valid = np.isfinite(z[core]).copy()
            if not valid.any():
                continue
            if lower:
                # Include lower-tier elevations beyond the native dataset edges,
                # not just in its internal holes. The alpha mask is still native.
                left, top, right, bottom = x - halo, y - halo, x + w + halo, y + h + halo
                z = np.pad(z, ((t - top, bottom - b), (l - left, right - r)), constant_values=np.nan)
                window = Window(left, top, right - left, bottom - top)
                core = np.s_[halo:halo + h, halo:halo + w]
            transform = ds.window_transform(window)
            bounds = array_bounds(*z.shape, transform)
            sky_view_join = None
            if lower:
                elev = np.full(z.shape, builder.NODATA, dtype='float32')
                projections = {}  # only this buffered window's bounds, never pixel data
                for other, is_native in lower:
                    coarser = _aligned_depth(other, transform, ds.crs, z.shape, builder, native=is_native,
                                             projections=projections)
                    if coarser is None:
                        # A disjoint grid would feather an all-NaN array into elev, a no-op.
                        continue
                    if is_native:
                        elev, _ = builder.feather_tier(elev, coarser, cell)
                    else:
                        elev[np.isfinite(coarser)] = coarser[np.isfinite(coarser)]
                beneath = elev
                elev, weight = builder.feather_tier_with_weight(beneath, z, cell)
                if (weight[core] < 1).any():
                    # Only the sky-view factor joins. The feathered depth, piles,
                    # and native alpha still come from the original path.
                    sky_view_join = (Nearshore(np.where(beneath != builder.NODATA, beneath, np.nan),
                                              cell, bounds, baked), weight)
                z = np.where(elev != builder.NODATA, elev, np.nan)
            light = None
            if lighting is not None:
                labels, links = lighting
                local = labels[t:b, l:r]
                if local.any():
                    light = (local, links)
            image = engine(z, cell, bounds, baked, sky_view_join=sky_view_join, lighting=light)
            yield x, y, w, h, core, valid, image


def _bake(ds, lower, baked, outputs, builder, *, native=False, detail=None, chunk=None, shade_water=True,
          lighting=None):
    """Bake at source spacing on a fixed grid. Halo elevations cannot add output support."""
    import numpy as np
    from rasterio.windows import Window
    from skippercast.relief.nearshore import to_bytes

    for x, y, w, h, core, valid, image in assemble_windows(
            ds, lower, baked, builder, native=native, detail=detail, chunk=chunk, shade_water=shade_water,
            lighting=lighting):
        for variant, output in outputs.items():
            rgba = np.zeros((4, h, w), dtype='uint8')
            rgba[:3, valid] = to_bytes(image.base(variant)[core])[valid].T
            rgba[3, valid] = 255
            output.write(rgba, window=Window(x, y, w, h))


def _tile(ds, z, x, y, builder):
    import numpy as np
    from rasterio.transform import array_bounds
    from rasterio.warp import Resampling, reproject

    transform, _ = builder.tile_grid(z, x, y, pad=0)
    size = builder.TILE
    window = builder.overlap_window(ds, array_bounds(size, size, transform), 'EPSG:3857', margin=2)
    if window is None:
        return None
    src = ds.read(window=window)
    if not src[3].any():
        return None
    dest = np.zeros((4, size, size), dtype='float32')
    mask = np.zeros((size, size), dtype='uint8')
    grid = dict(src_transform=ds.window_transform(window), src_crs=ds.crs,
                dst_transform=transform, dst_crs='EPSG:3857', tolerance=0)
    reproject(src[3], mask, **grid, resampling=Resampling.nearest)
    # RGB at invalid cells is already zero. Un-premultiply after bilinear resampling
    # to prevent black edges; a nearest validity mask forbids expansion into nodata.
    reproject(src, dest, **grid, resampling=Resampling.bilinear)
    valid = (mask != 0) & (dest[3] > 0)
    out = np.zeros((size, size, 4), dtype='uint8')
    out[valid, :3] = np.clip(np.rint(dest[:3, valid].T * (255 / dest[3, valid, None])), 0, 255).astype('uint8')
    out[valid, 3] = 255
    return out


@contextmanager
def _evidence_band(bg, background, builder):
    """Keep the original mosaic's validity on its own grid for repeated nearest sampling.

    Rasterio copies an array source for every warp. A single byte band lets GDAL
    read just the blocks needed by each tile. Never infer evidence from paint.
    """
    import rasterio
    from rasterio.io import MemoryFile

    with MemoryFile() as memory:
        with memory.open(driver='GTiff', width=background.width, height=background.height, count=1,
                         dtype='uint8', nodata=0, transform=background.transform, crs=background.crs,
                         tiled=True) as dst:
            for start in range(0, background.height, 1024):
                stop = min(start + 1024, background.height)
                mask = (bg[start:stop] != builder.NODATA).astype('uint8')
                dst.write(mask, 1, window=((start, stop), (0, background.width)))
        with memory.open() as src:
            yield rasterio.band(src, 1)


def _mosaic_evidence(band, z, x, y, builder):
    """Sample the masked mosaic at exact tile pixel centers, without blending."""
    import numpy as np
    from rasterio.warp import Resampling, reproject

    transform, _ = builder.tile_grid(z, x, y, pad=0)
    evidence = np.zeros((builder.TILE, builder.TILE), dtype='uint8')
    reproject(band, evidence, dst_transform=transform, dst_crs='EPSG:3857',
              dst_nodata=0, resampling=Resampling.nearest, tolerance=0)
    return evidence != 0


def _bake_workers():
    """Processes for the per-grid bakes: SKIPPERCAST_RELIEF_BAKE_WORKERS, else up to BAKE_WORKERS."""
    value = os.environ.get(BAKE_WORKERS_ENV, '').strip()
    if not value:
        return max(1, min(BAKE_WORKERS, os.cpu_count() or 1))
    if not value.isdigit() or int(value) < 1:
        raise ValueError(f'{BAKE_WORKERS_ENV} must be a whole number of at least 1, got {value!r}')
    return int(value)


def _bake_grid(job, baked):
    """Bake one grid's scratch images from source paths (in this process or a spawned worker)."""
    import rasterio

    if isinstance(baked, tuple):
        # A style view cannot be pickled: a worker reloads the same version and proves the digest.
        from skippercast import style

        version, digest, root = baked
        baked = style.load(version, root=root).view('baked')
        if baked.digest('baked') != digest:
            raise receipts.ReceiptError('bake worker loaded a different baked style than the stage')
    builder = _builder()
    with ExitStack() as stack:
        ds = stack.enter_context(rasterio.open(job['path']))
        lower = [(stack.enter_context(rasterio.open(path)), native) for path, native in job['lower']]
        lighting = None
        if job.get('lighting_sources') is not None:
            if job['native'] or lower or not job['shade_water']:
                raise receipts.ReceiptError('only the shaded overview may use contributor lighting')
            lighting = contributor_light.build(ds, job['lighting_sources'])
        with ExitStack() as writers:
            outputs = {v: writers.enter_context(rasterio.open(path, 'w', **job['profile']))
                       for v, path in job['outputs'].items()}
            _bake(ds, lower, baked, outputs, builder, native=job['native'], shade_water=job['shade_water'],
                  lighting=lighting)
        if job['certified'] is not None:
            support, target = job['certified']
            with rasterio.open(support) as cert, rasterio.open(target, 'w', **job['profile']) as dst:
                if (cert.count != 1 or cert.dtypes[0] != 'uint8' or cert.shape != ds.shape
                        or cert.crs != ds.crs or cert.transform != ds.transform):
                    raise ValueError('support grid must be aligned with native elevation and single-band uint8')
                _bake(ds, (), baked, {'closeup': dst}, builder, native=True, detail=cert)
    if 'checkpoint' in job:
        # All GDAL writers (including the certified mask bake) have closed. Each
        # worker commits its own result, even if an earlier grid is still busy.
        marker, paths = job['checkpoint']
        receipts.write_json_atomic(marker, _grid_record(marker, paths))


def _grid_record(marker, paths):
    return {'binding': marker.parent.name, 'grid': marker.stem,
            'files': {p.name: receipts.sha256_file(p) for p in paths.values()}}


def _resume_grid(previous, index, paths):
    """Read only complete scratch sets from retained attempts. Never take paths from JSON."""
    for directory in previous:
        marker = directory / f'{index}.json'
        products = {v: directory / path.name for v, path in paths.items()}
        if any(p.is_symlink() or not p.is_file() for p in (marker, *products.values())):
            continue
        try:
            if receipts.read_receipt(marker) == _grid_record(marker, products):
                return products
        except (OSError, UnicodeError, receipts.ReceiptError):
            continue  # an interrupted or unreadable checkpoint is a cache miss
    return None


def _shipped_style(baked):
    """(version, baked digest, style directory) a worker can reload, or None to bake in-process.
    The stage resolves its style under the recipe root; tests and tools may use the package's."""
    from skippercast import style

    for root in dict.fromkeys((render_config.repo_root() / 'style', style._STYLE_DIR)):
        try:
            if style.load(baked.version, root=root).view('baked').digest('baked') == baked.digest('baked'):
                return baked.version, baked.digest('baked'), str(root)
        except (LookupError, OSError, ValueError):
            continue
    return None


def _bake_all(jobs, baked):
    """Bake every grid. The scratch pixels do not depend on order or process, so the archive bytes
    are the same for any worker count; spawn (not fork) keeps GDAL state out of the workers."""
    workers = min(_bake_workers(), len(jobs))
    shipped = _shipped_style(baked) if workers > 1 else None
    if shipped is None:
        for job in jobs:
            _bake_grid(job, baked)
        return
    with ProcessPoolExecutor(workers, mp_context=get_context('spawn')) as pool:
        for _ in pool.map(_bake_grid, jobs, [shipped] * len(jobs)):
            pass


def _render(source, manifest, rows, bounds, out, label, baked, *, water=None, generation=None, lighting_sources=None):
    import numpy as np
    import rasterio
    from rasterio.warp import transform_bounds
    from skippercast.relief.pmtiles_v3 import write_pmtiles

    builder = _builder()
    west, south, east, north = bounds
    if not (-180 <= west < east <= 180 and -85.05112878 <= south < north <= 85.05112878):
        raise ValueError('clip bounds must be ordered W S E N within Web Mercator')
    clip = transform_bounds('EPSG:4326', 'EPSG:3857', *bounds)
    tiles, by_zoom, evidence_top = {}, {}, -1
    with TemporaryDirectory(dir=out) as scratch, ExitStack() as stack:
        scratch = Path(scratch)
        work, previous = scratch, []
        if generation is not None:
            # run_stage recovers a killed tiles.tmp-* as tiles.failed-* before
            # the next attempt. Keep its scratch there, outside every release.
            binding = receipts.sha256_bytes(receipts.canonical(
                [generation, label, baked.digest('baked'), parity.engine_runtime(),
                 rasterio.__version__, rasterio.__gdal_version__]))
            work = out / f'.bakes-{binding}'
            work.mkdir()
            previous = [old / work.name for old in out.parent.glob('tiles.failed-*')
                        if not old.is_symlink() and not (old / work.name).is_symlink()
                        and (old / work.name).is_dir()]
        if rows:
            records = [dict(row) for row in rows]
            for row in records:
                for key in ('path', 'support_path'):
                    if row.get(key) is not None:
                        row[key] = str(manifest.parent / Path(row[key]).expanduser())
            resolved = scratch / 'native.json'
            resolved.write_bytes(receipts.canonical(records))
            sources = builder.load_native_manifest(resolved)
        else:
            sources = []
        background = stack.enter_context(rasterio.open(source))
        if background.crs.to_epsg() != 3310 or background.count != 1:
            raise ValueError('expected one mosaic band in EPSG:3310')
        bg = _depth(background, None, builder)
        bg[~np.isfinite(bg)] = builder.NODATA
        grids = [(None, background)] + [(s, stack.enter_context(rasterio.open(s['path']))) for s in sources]
        lower, jobs, planned, cells = [], [], [], {}
        for i, (row, ds) in enumerate(grids):
            cell = ds.res[0]
            transform = ds.transform
            if (transform.a <= 0 or transform.e >= 0 or transform.b or transform.d
                    or not math.isclose(cell, ds.res[1], rel_tol=1e-6)):
                raise ValueError('nearshore expects north-up square cells')
            cells['mosaic' if row is None else f'native:{row["id"]}'] = cell
            cap = 13 if row is None else min(builder.source_maxzoom(row), baked.native_max_zoom(cell))

            profile = dict(driver='GTiff', width=ds.width, height=ds.height, count=4, dtype='uint8',
                           transform=ds.transform, crs=ds.crs, tiled=True, compress='deflate')
            variants = ['overview', 'closeup'] if row is not None and cell <= 2 and cap >= 15 else ['overview']
            paths = {v: work / f'{i}-{v}.tif' for v in variants}
            certified = None
            if row is not None and cap > 15 and builder.has_support(row):
                # Certified zooms cannot use the feather's estimated elevations. This is the
                # same closeup style on a masked, unblended grid, not a third look.
                paths['certified'] = work / f'{i}-certified.tif'
                certified = (row['support_path'], str(paths['certified']))
            # Each grid's bake reads only source elevations (its own and the lower tiers'),
            # never another bake, so the grids can bake in any order or at once.
            resumed = _resume_grid(previous, i, paths)
            if resumed is None:
                jobs.append(dict(path=str(source if row is None else row['path']), lower=list(lower),
                                 native=row is not None, profile=profile,
                                 lighting_sources=lighting_sources if row is None else None,
                                 outputs={v: str(paths[v]) for v in variants}, certified=certified,
                                 # Only Morro Bay's mosaic overview loses the water texture.
                                 shade_water=row is not None or label != 'morro-bay'))
                if generation is not None:
                    jobs[-1]['checkpoint'] = (work / f'{i}.json', paths)
            lower.append((str(source if row is None else row['path']), row is not None))
            planned.append((row, cap, resumed or paths))
        if generation is not None:
            print(f'tiles: reused {len(grids) - len(jobs)}/{len(grids)} verified grid bakes', flush=True)
        _bake_all(jobs, baked)
        flats = 0
        if water is not None:
            # Display only: the overview cells NOAA calls ocean never show the land paint (SHORE_FLATS).
            _, _, paths = planned[0]
            recoloured = scratch / '0-overview-water.tif'
            flats = water_flats(paths['overview'], recoloured, (bg != builder.NODATA) & (bg >= 0), water,
                                flat_water_rgb(baked, background.res[0], label != 'morro-bay'))
            paths['overview'] = recoloured
        products = [(row, cap, {v: stack.enter_context(rasterio.open(path)) for v, path in paths.items()})
                    for row, cap, paths in planned]
        overview_image = products[0][2]['overview']  # the mosaic product (row None) comes first
        top = max(cap if 'certified' in images else min(cap, 15) for _, cap, images in products)
        if water is not None or top > 13:
            band = stack.enter_context(_evidence_band(bg, background, builder))
        for z in range(builder.MINZOOM, top + 1):
            use = [(row, images) for row, cap, images in products if z <= cap and (row is None) == (z <= 13)]
            bx, by = builder.tile_range(bounds, z)
            candidates = {}
            for row, images in use:
                overview = images['overview']
                image = images.get('certified') if z > 15 else images.get('closeup', overview) if z >= 15 else overview
                footprint = row['bounds'] if row else transform_bounds(overview.crs, 'EPSG:4326', *overview.bounds, densify_pts=21)
                xs, ys = builder.tile_range(footprint, z)
                for x in range(max(xs.start, bx.start), min(xs.stop, bx.stop)):
                    for y in range(max(ys.start, by.start), min(ys.stop, by.stop)):
                        candidates.setdefault((x, y), []).append((row, image))
            support, count, omitted, clipped, underlay_only = {}, 0, 0, 0, 0
            for (x, y), eligible in sorted(candidates.items()):
                region = builder.tile_core_region(z, x, y, clip)
                rgba = np.zeros((builder.TILE, builder.TILE, 4), dtype='uint8')
                measured = np.zeros(rgba.shape[:2], dtype=bool)
                native_core = np.zeros_like(measured)
                used = []
                has_evidence = _mosaic_evidence(band, z, x, y, builder) if z > 13 else None
                if z > 15:
                    background_core, _ = builder.warp_window(bg, background.transform, background.crs, z, x, y, pad=0)
                for row, image in eligible:
                    tile = _tile(image, z, x, y, builder) if image is not None else None
                    pixels = region & (tile[..., 3] != 0) if tile is not None else np.zeros_like(measured)
                    if z > 15:
                        cert = np.zeros_like(measured, dtype='uint8')
                        raw, _ = builder.warp_native(row, z, x, y, 0, builder.DETAIL_M, certified=cert)
                        valid = region & (raw != builder.NODATA)
                        native_core |= valid
                        measured[valid] = (cert[valid] == 1) & pixels[valid]
                        pixels &= valid
                    if has_evidence is not None:
                        # Clip paint without changing the certification test above.
                        pixels &= has_evidence
                    if tile is not None and pixels.any():
                        rgba[pixels] = tile[pixels]
                        if row is not None:
                            used.append(row)
                if z > 15:
                    if not native_core.any():
                        continue
                    if ((native_core | (background_core != builder.NODATA)) & region & ~measured).any():
                        omitted += 1
                        continue
                surveyed = bool(rgba[..., 3].any())
                if water is not None:
                    ground = builder.tile_grid(z, x, y, pad=0)[1]
                    fraction = water_fraction(water, z, x, y, builder)
                    # Farther than SHORE_BAND_M from NOAA ocean, --water changes nothing (no underlay, no clip).
                    near = True
                    if not (fraction > 0).all() and (13 < z <= 15 or ((fraction == 0) & (rgba[..., 3] != 0)).any()):
                        near = near_water(water, z, x, y, builder, math.ceil(SHORE_BAND_M / ground))
                    if 13 < z <= 15:
                        # Display-only underlay: native gaps and intertidal flats show the mosaic overview.
                        bg_tile = _tile(overview_image, z, x, y, builder)
                        if bg_tile is not None:
                            rgba = underlay(rgba, bg_tile, region & has_evidence & near)
                if not rgba[..., 3].any():
                    continue
                # Survey evidence is recorded before the display-only shore clip, so --water never
                # changes support or coverage; 'tiles' still counts only the tiles the archive holds.
                if surveyed:
                    evidence_top = max(evidence_top, z)
                for row in used:
                    entry = support.setdefault(row['id'], dict(id=row['id'], resolution_m=row['resolution_m'], tiles=0))
                    entry['tiles'] += 1
                if water is not None:
                    # Certified zooms (z16+) only clip at the shore; they never get fill colour.
                    fill_px = int(SHORE_FILL_M / ground) if z <= 15 else 0
                    # Fill may only show where QA's land test reads water: the mosaic's own water (MB-01
                    # +3 m mask) or a pixel the NOAA ocean polygon touches (G's NOAA-shoreline standard).
                    evidence = True
                    if fill_px > 0:
                        evidence = (has_evidence if has_evidence is not None
                                    else _mosaic_evidence(band, z, x, y, builder)) | (fraction > 0)
                    rgba = shore_edge(rgba, fraction, region, fill_px, near, evidence)
                    if not rgba[..., 3].any():
                        clipped += int(surveyed)
                        continue
                tiles[z, x, y] = builder.encode_png(rgba)
                count += 1
                underlay_only += int(not surveyed)
            by_zoom[str(z)] = dict(tiles=count, omitted_uncertified=omitted,
                                   limit_m=builder.DETAIL_M if z > 15 else builder.SHALLOW_M,
                                   sources=sorted(support.values(), key=lambda s: (s['resolution_m'], s['id'])))
            if water is not None:
                # tiles - shore_underlay_only + shore_clipped = the tiles a run without --water holds.
                by_zoom[str(z)]['shore_clipped'] = clipped
                by_zoom[str(z)]['shore_underlay_only'] = underlay_only
        if not tiles:
            raise ValueError('no survey support in requested zoom range')
        minzoom, maxzoom = min(t[0] for t in tiles), max(t[0] for t in tiles)
        coverage = builder.coverage(bg, background.res, sources if evidence_top > 13 else [], bounds)
    center = ((west + east) / 2, (south + north) / 2)
    # Do not stamp a producer version or full-style hash into archive bytes: only
    # the baked style can affect those bytes, and the receipt owns provenance.
    fields = ('id', 'resolution_m', 'survey_id', 'survey_dates', 'vertical_datum', 'source_url',
              'source_file', 'archive_sha256', 'depth_semantics', 'release_date')
    metadata = dict(name=f'SkipperCast {label} seafloor (Nearshore)', format='png', type='baselayer', version='1',
                    description='Styled public bathymetry, nominal survey datums; NOT FOR NAVIGATION.',
                    attribution='Survey sources: ' + ', '.join(row.get('survey_id', row['id']) for row in sources)
                    if sources else 'Public bathymetric surveys (via SkipperCast)',
                    minzoom=minzoom, maxzoom=maxzoom, bounds=bounds, center=[*center, 10],
                    native_sources=[{k: row[k] for k in fields if k in row} for row in sources],
                    shallow_limit_m=builder.SHALLOW_M, feather_m=builder.FEATHER_M if sources else 0,
                    native_support_by_zoom=by_zoom, detail_coverage=coverage)
    if water is not None:
        metadata['shore_edge'] = dict(shoreline='NOAA ocean polygon', samples=SHORE_SAMPLES, fill_m=SHORE_FILL_M,
                                      band_m=SHORE_BAND_M, underlay='mosaic-overview', blend_px=SHORE_BLEND_PX,
                                      flats=SHORE_FLATS, flats_cells=flats)
    write_pmtiles(out / 'relief.pmtiles', tiles.items(), metadata=metadata, bounds=bounds,
                  minzoom=minzoom, maxzoom=maxzoom, center=(10, *center))
    (out / 'coverage.json').write_bytes(receipts.canonical(dict(coverage, archive='relief.pmtiles')) + b'\n')
    if generation is not None:
        shutil.rmtree(work)  # only this attempt's newly created scratch, never a failed attempt
    return cells
