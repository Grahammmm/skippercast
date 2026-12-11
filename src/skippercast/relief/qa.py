"""R7: measure the packaged relief bytes, then hand them to the review envelope.

Take fixed-camera shots with `region.py shots` (it runs qa_shots.mjs under a receipt) first, then pass
its shots.json here; a pack that the capture stage did not produce for this release is refused, and
each capture must show the navigation notice and rendered Chart pixels.
Mosaic elevation (NAVD88, positive up), contributor IDs and support classes
must be outputs of the packaged tile producer's elevation input (see _bind_evidence). For z16–17,
--fine-proof Z PATH
is a three-band raster (support class, elevation m positive up, native spacing
m) on that zoom's exact EPSG:3857 pixel lattice, from the current tile producer.
It describes the final contributing support after any resampling/blending;
no summary or nominal resolution can substitute for it. Unproved paint fails.

The measured-label footprint is the packaged zone layer (layers/public/zone/detail.geojson). Depth
contours are not packaged: the current `contours` stage receipt is an implicit upstream, and its
contour evidence must come from the tiles' own mosaic. Central releases declaring whole-line
contours must have depth features in both the full and overview files.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from contextlib import ExitStack
import math
import mmap
from pathlib import Path
import struct
import warnings

from skippercast.paths import repo_root
from skippercast.platform.depth_contours import FT_V2, FT_V3, V2_MINZOOM, V2_NATIVE_ZOOM, v3_rule, v3_view
from skippercast.platform import depth_contours as dc
from skippercast.relief import package, receipts, stage_regions
from skippercast.relief import tiles as relief_tiles
from skippercast.seafloor.rough_first import read_tiles

ARCHIVE_BUDGET = 1_500_000_000
DETAIL = package.LAYERS + 'zone/detail.geojson'  # the zone stage's leaf; packaged in release.json
# Depth contours are not in release.json (inventory leaves them to the contour channel). QA reads the
# contour stage's own output and binds it to its current receipt and to the same mosaic as the tiles.
CONTOURS = 'layers/contours/contours.geojson'
OVERVIEW = 'layers/contours/contours-overview.geojson'
DEVICES = {'desktop': [1200, 800], 'phone': [390, 844]}
THEMES = ('dark', 'light')
WEB_HALF = 20037508.342789244
MEASURED_TIERS = {'1m-measured', '2m', '5m'}
NOTICE_MIN = (100, 10)  # px: the smallest box that can hold the NOT FOR NAVIGATION line

# Owner decision D3, ROLL-A-QA-DISPOSITION-0305.md (bins from diagnosis REPORT §3).
SEAM_LSTAR_LIMIT = 3
SEAM_TOTAL_FACTOR = 1.25
SEAM_EXCESS_FLOOR = 25
SEAM_BIN_FACTOR = 1.5
SEAM_BIN_MIN_PAIRS = 1_000
SEAM_DEPTH_EDGES = (-91.44, -30, -10, -3, 0)
SEAM_STEP_EDGES = (0, .25, .5, 1, 2)
SEAM_REVIEW_LIMIT = 50


def _json(path):
    return package.decode_document(path.read_bytes())


def _inside(inner, outer, tolerance=0):
    w, s, e, n = inner
    ow, os, oe, on = outer
    return ow - tolerance <= w < e <= oe + tolerance and os - tolerance <= s < n <= on + tolerance


def _collection(root, layer, region):
    doc = _json(package.artifact_path(root, layer))
    if (doc.get('type') != 'FeatureCollection' or doc.get('region') != region
            or not isinstance(doc.get('features'), list)):
        raise ValueError(f'invalid regional GeoJSON: {layer}')
    return doc['features']


def contour_counts(doc, region, *, required_path=None):
    """Count depth features by interval; ancillary boundaries never count."""
    provenance = doc.get('provenance', {})
    metric = 'contour_count_by_interval_ft'
    contour_set = provenance.get('set')
    # A hold marker anywhere means the artifact cannot be public evidence.
    dc._require_not_held(doc, {'id': region})
    if contour_set == dc.M_V1:
        metric = 'contour_count_by_depth_m'
        features = doc.get('features')
        if (doc.get('type') != 'FeatureCollection' or provenance.get('region_id') != region
                or provenance.get('units') != 'm' or provenance.get('shelf_limit_m') != dc.M_SHELF_LIMIT
                or 'shelf_limit_ft' in provenance or not isinstance(features, list)):
            raise ValueError(f'{metric}: expected public regional m-v1 contours')
        view = v3_view(provenance.get('contours'))
        counts = Counter()
        for feature in features:
            props = feature.get('properties') or {}
            if not dc.metre_rule(props, view):
                raise ValueError(f'{metric}: invalid m-v1 contour or edge')
            if props.get('kind') == 'contour':
                counts[str(props['depth_m'])] += 1
        if required_path and not counts:
            raise ValueError(f'{required_path}: no depth contours')
        return dict(counts)
    if (doc.get('type') != 'FeatureCollection' or provenance.get('region_id') != region
            or contour_set not in (FT_V2, FT_V3) or provenance.get('units') != 'ft'
            or provenance.get('publication_held') or not isinstance(doc.get('features'), list)):
        raise ValueError(f'{metric}: expected public regional ft-v2 or ft-v3 contours')
    view = v3_view(provenance.get('contours')) if contour_set == FT_V3 else None
    intervals = {8: '60', 11: '30', 13: '10', 15: '5'}
    counts = Counter()
    for feature in doc['features']:
        props = feature['properties']
        if props.get('kind') in ('survey-edge', 'unresolved-area'):
            continue
        if view is not None:
            tier = v3_rule(props, view) if props.get('kind') == 'contour' else None
            if tier is None:
                raise ValueError(f'{metric}: invalid ft-v3 tier or depth')
            counts[str(tier['minor_ft'])] += 1
            continue
        depth = props.get('depth_ft')
        start = V2_MINZOOM.get(depth) if type(depth) is int else None
        if props.get('kind') != 'contour' or start is None or props.get('minzoom') not in (start, max(start, V2_NATIVE_ZOOM)):
            raise ValueError(f'{metric}: invalid contour depth or start zoom')
        # The native z14 replacement inherits its depth tier, not a new interval.
        counts[intervals[start]] += 1
    if required_path and not counts:
        raise ValueError(f'{required_path}: no depth contours')
    return dict(counts)


def _detail_count(features, elevation, support):
    import numpy as np
    from rasterio.features import geometry_mask, geometry_window
    from rasterio.warp import transform_geom
    from rasterio.errors import WindowError
    from shapely import STRtree
    from shapely.geometry import shape, mapping, box
    from rasterio.windows import Window, bounds

    parts = []
    for feature in features:
        props = feature['properties']
        tier = props.get('tier')
        if tier not in MEASURED_TIERS:
            continue
        geometry = shape(transform_geom('EPSG:4326', elevation.crs, feature['geometry']))
        if geometry.is_empty or not geometry.is_valid or geometry.geom_type not in ('Polygon', 'MultiPolygon'):
            raise ValueError('measured_label_uncertified_cells: invalid measured footprint')
        parts.append((tier, geometry))
    if not parts:
        return 0
    extent = box(*elevation.bounds).buffer(0.001)
    if any(not extent.covers(geom) for _, geom in parts):
        raise ValueError('measured_label_uncertified_cells: measured footprint outside evidence grid')
    # Union per window: a cell with conflicting/repeated labels counts once.
    tree = STRtree([geom for _, geom in parts])
    windows = set()
    for _, geom in parts:
        try:
            window = geometry_window(elevation, [mapping(geom)])
        except WindowError:
            raise ValueError('measured_label_uncertified_cells: no evidence below measured footprint') from None
        for r in range(int(window.row_off) // 512, math.ceil((window.row_off + window.height) / 512)):
            for c in range(int(window.col_off) // 512, math.ceil((window.col_off + window.width) / 512)):
                windows.add((r, c))
    count = 0
    for r, c in sorted(windows):
        win = Window(c * 512, r * 512, min(512, elevation.width - c * 512), min(512, elevation.height - r * 512))
        ids = tree.query(box(*bounds(win, elevation.transform)), predicate='intersects')
        if not len(ids):
            continue
        depth = elevation.read(1, window=win, masked=True).astype('float32').filled(np.nan)
        cert = support.read(1, window=win, masked=True).filled(0) == 3 if support else False
        invalid = np.zeros(depth.shape, dtype=bool)
        for tiers, bad in (({'1m-measured'}, (~np.isfinite(depth)) | (depth > 0) | ~np.asarray(cert)),
                           ({'2m', '5m'}, (~np.isfinite(depth)) | (depth >= -20) | ~np.asarray(cert))):
            geoms = [mapping(parts[i][1]) for i in ids if parts[i][0] in tiers]
            if geoms:
                invalid |= bad & geometry_mask(geoms, depth.shape, elevation.window_transform(win), invert=True)
        count += int(np.count_nonzero(invalid))
    return count


def _lstar(rgb):
    import numpy as np

    srgb = rgb.astype('float32') / 255
    linear = np.where(srgb <= 0.04045, srgb / 12.92, ((srgb + 0.055) / 1.055) ** 2.4)
    y = 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
    return np.where(y > (6 / 29) ** 3, 116 * np.cbrt(y) - 16, (29 / 3) ** 3 * y)


def _tile_grid(z, x, y):
    from affine import Affine

    cell = 2 * WEB_HALF / (256 << z)
    return Affine(cell, 0, -WEB_HALF + x * 256 * cell, 0, -cell, WEB_HALF - y * 256 * cell)


def _fine_pixels(ds, grid):
    import numpy as np
    from rasterio.windows import Window

    if ds is None:
        return False
    # Exact pixel lattice; averaging evidence could turn two invalid cells into a valid one.
    col, row = ~ds.transform @ (grid.c, grid.f)
    if (ds.count != 3 or ds.crs.to_epsg() != 3857 or not math.isclose(ds.transform.a, grid.a, abs_tol=1e-9)
            or not math.isclose(ds.transform.e, grid.e, abs_tol=1e-9) or ds.transform.b or ds.transform.d
            or abs(col - round(col)) > 1e-5 or abs(row - round(row)) > 1e-5):
        raise ValueError('z16plus_uncertified_pixels: fine evidence not aligned to the tile pixel lattice')
    proof = ds.read(window=Window(round(col), round(row), 256, 256), boundless=True, masked=True)
    cls, depth, spacing = proof.astype('float32').filled(np.nan)
    return (cls == 3) & (depth >= -20) & (depth <= 0) & (spacing > 0) & (spacing <= 1)


def _on_tile(ds, grid, dtype, nodata):
    import numpy as np
    import rasterio
    from rasterio.warp import Resampling, reproject

    # Match the producer's exact nearest-neighbour lattice; an approximate
    # transform can pick a different source cell at a land or contributor edge.
    dest = np.full((256, 256), nodata, dtype=dtype)
    reproject(rasterio.band(ds, 1), dest, dst_transform=grid, dst_crs='EPSG:3857',
              dst_nodata=nodata, resampling=Resampling.nearest, tolerance=0)
    return dest


def _seam_bin_counts(low, high, delta_lstar):
    import numpy as np

    step = high - low
    gated = (high < 0) & (step < SEAM_STEP_EDGES[-1])
    n_steps = len(SEAM_STEP_EDGES) - 1
    ids = (np.searchsorted(SEAM_DEPTH_EDGES, low[gated], side='right') * n_steps
           + np.searchsorted(SEAM_STEP_EDGES[1:], step[gated], side='right'))
    n_bins = len(SEAM_DEPTH_EDGES) * n_steps
    return np.stack((np.bincount(ids, minlength=n_bins),
                     np.bincount(ids[delta_lstar[gated] > SEAM_LSTAR_LIMIT], minlength=n_bins)), axis=1)


def _seam_excess(seam_counts, same_counts) -> tuple[dict, bool]:
    bins = []
    failed_bin = False
    bands = (None, *SEAM_DEPTH_EDGES)
    ranges = (([d0, d1], [s0, s1]) for d0, d1 in zip(bands, bands[1:])
              for s0, s1 in zip(SEAM_STEP_EDGES, SEAM_STEP_EDGES[1:]))
    for (depth, step), (n, actual), (same, same_over) in zip(ranges, seam_counts, same_counts):
        n, actual, same, same_over = map(int, (n, actual, same, same_over))
        expected = n * same_over / same if same else 0.0
        fails = n >= SEAM_BIN_MIN_PAIRS and actual > SEAM_BIN_FACTOR * expected + SEAM_EXCESS_FLOOR
        failed_bin |= fails
        bins.append(dict(depth_band_m=depth, elevation_step_m=step, seam_pairs=n, actual=actual,
                         expected=expected, same_pairs=same, same_over_limit=same_over, failed=fails))
    actual = sum(row['actual'] for row in bins)
    expected = math.fsum(row['expected'] for row in bins)
    return (dict(actual=actual, expected=expected, bins=bins),
            failed_bin or actual > SEAM_TOTAL_FACTOR * expected + SEAM_EXCESS_FLOOR)


class _Lattice:
    """The tile lattice in the shape tiles.water_fraction expects (QA's _tile_grid, no padding)."""
    TILE = 256

    @staticmethod
    def tile_grid(z, x, y, pad=0):
        if pad:
            raise ValueError('QA reads the unpadded tile lattice only')
        return _tile_grid(z, x, y), None


def _shore_water(region, tile):
    """The NOAA ocean polygon the tile producer clipped its relief to (its pinned 'water' input), or None."""
    pinned = [row for row in tile['inputs'] if row['role'] == 'water']
    if not pinned:
        return None
    path = region.resolve(pinned[0]['path'])
    if len(pinned) != 1 or receipts.sha256_file(path) != pinned[0]['sha256']:
        raise ValueError("land_leak_pct: not the packaged tile producer's water input")
    return relief_tiles.read_water(path), pinned[0]['sha256']


def _raster_metrics(path, release, region_bounds, elevation, contributor, fine, water=None):
    import numpy as np
    from rasterio.errors import NotGeoreferencedWarning
    from rasterio.io import MemoryFile
    from rasterio.warp import transform_bounds

    sizes = defaultdict(list)
    painted = transparent = land = land_paint = outside = uncertified = unevidenced = seam_n = 0
    noaa_over_mosaic_land = alpha_over_share = 0
    seam_max = 0.0
    edges = {}
    seam_counts = np.zeros((len(SEAM_DEPTH_EDGES) * (len(SEAM_STEP_EDGES) - 1), 2), dtype='int64')
    same_counts = np.zeros_like(seam_counts)
    ungated = {name: [] for name in ('straddles_zero', 'land_colour', 'steep_step')}
    top_ungated = []

    def step(a, b, tile, origin, offset):
        nonlocal seam_n, seam_max
        ac, al, ae = a
        bc, bl, be = b
        valid = (ac > 0) & (bc > 0) & np.isfinite(al) & np.isfinite(bl)
        edge, same = valid & (ac != bc), valid & (ac == bc)
        low, high = np.minimum(ae, be), np.maximum(ae, be)
        delta = np.abs(al - bl)
        same_counts[:] += _seam_bin_counts(low[same], high[same], delta[same])
        if not edge.any():
            return
        lo, hi, dl = low[edge], high[edge], delta[edge]
        seam_n += dl.size
        seam_max = max(seam_max, float(dl.max()))
        seam_counts[:] += _seam_bin_counts(lo, hi, dl)

        # Like REPORT §3, separate shoreline transitions from both-land colour.
        # Steep steps can overlap either class; list each pair only once.
        classes = dict(straddles_zero=(lo < 0) & (hi >= 0), land_colour=lo >= 0,
                       steep_step=(hi - lo) >= SEAM_STEP_EDGES[-1])
        review = np.flatnonzero(np.logical_or.reduce(list(classes.values())))
        if not review.size:
            return
        for name, mask in classes.items():
            if mask.any():
                ungated[name].append(dl[mask])

        def endpoint(row, col):
            dy, row = divmod(row, 256)
            dx, col = divmod(col, 256)
            z, x, y = tile
            return [z, x + dx, y + dy, row, col]

        pixels = np.flatnonzero(edge)
        # Endpoints are [zoom, tile_x, tile_y, pixel_row, pixel_col].
        for i in review[np.argsort(-dl[review], kind='stable')[:SEAM_REVIEW_LIMIT]]:
            r, c = divmod(int(pixels[i]), edge.shape[1])
            r, c = r + origin[0], c + origin[1]
            top_ungated.append(dict(delta_lstar=float(dl[i]),
                                    endpoints=[endpoint(r, c), endpoint(r + offset[0], c + offset[1])],
                                    classes=[name for name, mask in classes.items() if mask[i]]))
        top_ungated.sort(key=lambda row: -row['delta_lstar'])
        del top_ungated[SEAM_REVIEW_LIMIT:]

    archive_size = path.stat().st_size
    if archive_size > ARCHIVE_BUDGET:
        return {'archive_bytes': archive_size, 'archive_budget_bytes': ARCHIVE_BUDGET}, ['archive_bytes']
    with path.open('rb') as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as archive:
        # read_tiles handles root/leaf directories and deduplicated runs. A view keeps
        # payloads in the mapped archive instead of making another archive-sized copy.
        view = memoryview(archive)
        tiles = {}
        try:
            tiles = read_tiles(view)
            if not tiles or archive[98:100] != bytes([1, 2]):
                raise ValueError('expected a nonempty PNG PMTiles archive')
            root_offset, root_length, meta_offset, meta_length = struct.unpack_from('<4Q', archive, 8)
            if not (127 <= root_offset < root_offset + root_length <= meta_offset
                    < meta_offset + meta_length <= archive_size):
                raise ValueError('invalid PMTiles metadata span')
            from gzip import decompress
            meta = package.decode_document(decompress(archive[meta_offset:meta_offset + meta_length]))
            header_zooms = list(archive[100:102])
            header_bounds = [v / 1e7 for v in struct.unpack_from('<4i', archive, 102)]
            rw, rs, re, rn = transform_bounds('EPSG:4326', 'EPSG:3857', *region_bounds)
            seam_zoom = max((z for z, _, _ in tiles if z <= 13), default=None)
            for (z, x, y), blob in sorted(tiles.items()):
                sizes[z].append(len(blob))
                with warnings.catch_warnings(), MemoryFile(bytes(blob), ext='.png') as memory:
                    warnings.simplefilter('ignore', NotGeoreferencedWarning)
                    with memory.open(driver='PNG') as tile:
                        channels = [c.name for c in tile.colorinterp]
                        if (tile.shape != (256, 256) or tile.dtypes[0] != 'uint8'
                                or channels not in (['red', 'green', 'blue'], ['red', 'green', 'blue', 'alpha'])):
                            raise ValueError('expected a 256×256 8-bit RGB or RGBA tile')
                        rgb = tile.read([1, 2, 3])
                        alpha = tile.read(4) if tile.count == 4 else tile.dataset_mask()
                        opaque = alpha != 0
                grid = _tile_grid(z, x, y)
                elevation_m = _on_tile(elevation, grid, 'float32', float('nan'))
                # Nodata and cells outside the evidence grid warp to NaN, which is neither land nor
                # sea. Such paint has no land-mask proof and fails on its own, instead of silently
                # counting as non-land.
                has_evidence = np.isfinite(elevation_m)
                is_land = has_evidence & (elevation_m > 3)  # MB-01: +3 m NAVD88 mask
                if water is not None:
                    # G's standard is the official NOAA shoreline: where the tile producer clipped to
                    # a reviewed NOAA ocean polygon, a pixel that polygon touches is not land and the
                    # polygon is land/water evidence of its own, but only while the tile's alpha stays
                    # within the producer's rounded 255 x ocean share there. Paint past that share
                    # (incl. an opaque RGB tile) covers the land part of the pixel and stays land.
                    share = relief_tiles.water_fraction(water, z, x, y, _Lattice)
                    wet = share > 0
                    over = wet & (alpha > np.rint(255 * np.clip(share, 0, 1)))
                    noaa_over_mosaic_land += int(np.count_nonzero(is_land & wet))
                    alpha_over_share += int(np.count_nonzero(over))
                    clipped = wet & ~over
                    is_land &= ~clipped
                    has_evidence |= clipped
                painted += int(np.count_nonzero(opaque))
                unevidenced += int(np.count_nonzero(opaque & ~has_evidence))
                transparent += int(np.count_nonzero(~opaque))
                land += int(np.count_nonzero(is_land))
                land_paint += int(np.count_nonzero(opaque & is_land))
                lon_x = grid.c + (np.arange(256) + 0.5) * grid.a
                lat_y = grid.f + (np.arange(256) + 0.5) * grid.e
                in_box = ((lat_y[:, None] >= rs) & (lat_y[:, None] <= rn)
                          & (lon_x >= rw) & (lon_x <= re))
                outside += int(np.count_nonzero(opaque & ~in_box))
                if z >= 16:
                    proof = _fine_pixels(fine.get(z), grid) if z in (16, 17) else False
                    uncertified += int(np.count_nonzero(opaque & ~np.asarray(proof)))
                if z == seam_zoom:
                    codes = _on_tile(contributor, grid, contributor.dtypes[0], 0)
                    light = np.where(opaque, _lstar(rgb), np.nan)
                    tile = (z, x, y)
                    layers = (codes, light, elevation_m)
                    step(tuple(a[:-1] for a in layers), tuple(a[1:] for a in layers), tile, (0, 0), (1, 0))
                    step(tuple(a[:, :-1] for a in layers), tuple(a[:, 1:] for a in layers), tile, (0, 0), (0, 1))
                    if (x - 1, y) in edges:
                        step(edges[x - 1, y][0], tuple(a[:, :1] for a in layers), tile, (0, -1), (0, 1))
                    if (x, y - 1) in edges:
                        step(edges[x, y - 1][1], tuple(a[:1] for a in layers), tile, (-1, 0), (1, 0))
                    edges[x, y] = (tuple(a[:, -1:].copy() for a in layers),
                                   tuple(a[-1:].copy() for a in layers))
        finally:
            # Keep views from escaping and holding the mapping open even on failure.
            for blob in tiles.values():
                blob.release()
            view.release()
    declared = release['bounds']
    bounds_ok = (_inside(declared, region_bounds) and all(abs(a - b) <= 5.1e-8 for a, b in zip(header_bounds, declared))
                 and outside == 0)
    def size_summary(values):
        values.sort()
        return dict(count=len(values), p50=values[math.ceil(len(values) * .5) - 1],
                    p90=values[math.ceil(len(values) * .9) - 1])

    seam_report, excess = _seam_excess(seam_counts, same_counts)
    ungated_stats = {}
    for name, chunks in ungated.items():
        values = np.concatenate(chunks) if chunks else np.empty(0)
        ungated_stats[name] = dict(count=values.size,
                                   p99=float(np.percentile(values, 99)) if values.size else None,
                                   max=float(values.max()) if values.size else None)
    metrics = dict(land_leak_pct=100 * land_paint / land if land else 0.0, land_pixels=land,
                   painted_land_pixels=land_paint, transparent_share=transparent / (painted + transparent),
                   painted_pixels=painted, painted_without_land_evidence=unevidenced,
                   bounds_vs_region=dict(ok=bounds_ok, archive=header_bounds, declared=declared, region=region_bounds, painted_outside=outside),
                   seam_delta_lstar={'max': round(seam_max, 6) if seam_n else None, 'edge_pairs': seam_n,
                                     'zoom': seam_zoom, 'basis': 'mosaic contributor boundaries'},
                   seam_delta_lstar_max=round(seam_max, 6) if seam_n else None,
                   seam_excess=dict(seam_report, ungated=ungated_stats, top_ungated=top_ungated),
                   z16plus_uncertified_pixels=uncertified, archive_bytes=archive_size, archive_budget_bytes=ARCHIVE_BUDGET,
                   tile_bytes_by_zoom={str(z): size_summary(v) for z, v in sorted(sizes.items())},
                   navigation_archive=package.DISCLAIMER in str(meta.get('description', '')),
                   zooms_ok=([min(sizes), max(sizes)] == [release['minzoom'], release['maxzoom']]
                             == header_zooms and max(sizes) <= 17))
    if water is not None:
        metrics['shore_water'] = dict(land_rule='MB-01 +3 m mask, except pixels the NOAA ocean polygon touches '
                                                'whose alpha is at most round(255 x ocean share)',
                                      noaa_water_over_mosaic_land_pixels=noaa_over_mosaic_land,
                                      alpha_over_ocean_share_pixels=alpha_over_share)
    failures = [name for name, failed in (
        ('land_leak_pct', land_paint), ('painted_without_land_evidence', unevidenced),
        ('painted_pixels', not painted), ('bounds_vs_region', not bounds_ok),
        ('seam_excess', excess), ('z16plus_uncertified_pixels', uncertified),
        ('zooms_ok', not metrics['zooms_ok'])) if failed]
    return metrics, failures


def _current_upstream(region, row):
    """The verified current receipt that a receipt's upstream row names."""
    verdict = receipts.check(region, row['stage'], row.get('scope'))
    if not verdict.done or verdict.receipt['generation'] != row['generation']:
        raise ValueError(f'{row["stage"]}: upstream receipt is not done and current')
    return verdict.receipt


def _bind_evidence(region, package_receipt, archive, evidence):
    """Require every evidence raster to belong to the producer of the packaged tiles.

    The packaged relief.pmtiles must be an output of exactly one current upstream receipt of the
    package (the tile producer). QA's elevation must be that producer's own elevation input, byte for
    byte. Contributor and support must come from the receipt that produced that elevation; fine-zoom
    proofs from that receipt or from the tile producer. Another current public stage's rasters, or a
    proof of different source data, cannot certify these tiles.
    """
    def owns(doc, ref):
        return any((o['path'], o['sha256']) == ref for o in doc['outputs'])

    makers = [doc for doc in (_current_upstream(region, row) for row in package_receipt['upstream'])
              if owns(doc, (package.ARCHIVE, archive['sha256']))]
    if len(makers) != 1 or makers[0].get('scope') not in (None, 'public'):
        raise ValueError('elevation: the packaged tiles have no single current public tile producer')
    tile = makers[0]
    pinned = [i for i in tile['inputs'] if i['role'] == 'elevation']
    if len(pinned) != 1 or evidence['elevation'] != (pinned[0]['path'], pinned[0]['sha256']):
        raise ValueError("elevation: not the packaged tile producer's elevation input")
    mosaics = [doc for doc in (_current_upstream(region, row) for row in tile['upstream'])
               if owns(doc, evidence['elevation'])]
    if len(mosaics) != 1 or mosaics[0].get('scope') not in (None, 'public'):
        raise ValueError('elevation: the tile producer input has no single current public producer')
    for role, ref in evidence.items():
        owners = (mosaics[0],) if role in ('contributor', 'support') else (mosaics[0], tile)
        if role != 'elevation' and not any(owns(doc, ref) for doc in owners):
            raise ValueError(f'{role}: not an output of the packaged tile producer or its elevation producer')
    return mosaics[0], tile


def _bind_contours(contour, pinned, mosaic):
    """Require the contour evidence to be the current contour stage's own output, traced from the tiles' mosaic.

    Contours are not release layers, so release.json cannot pin them; the contour receipt does. A
    contours.geojson from any other writer, an older generation, or a different mosaic cannot supply
    the contour counts of this release.
    """
    produced = {(o['path'], o['sha256']) for o in contour['outputs']}
    if contour.get('scope') is not None or not pinned.items() <= produced:
        raise ValueError('contour_count_by_interval_ft: not an output of the current contour stage')
    if (mosaic['stage'], mosaic.get('scope'), mosaic['generation']) not in {
            (u['stage'], u.get('scope'), u['generation']) for u in contour['upstream']}:
        raise ValueError("contour_count_by_interval_ft: contours were not traced from the packaged tiles' mosaic")


def _capture_outputs(region, manifest, digest, package_generation):
    """Outputs of the current capture-stage receipt that the pack must come from.

    A pack is accepted as MB-08 evidence only when `region.py shots` (the repo capture script run under
    a receipt) produced it from this exact release; a hand-built or foreign pack has no such receipt.
    """
    verdict = receipts.check(region, 'shots')
    doc = verdict.receipt
    if (not verdict.done or doc is None or doc.get('scope') is not None
            or {(u['stage'], u.get('scope'), u['generation']) for u in doc['upstream']}
            != {('package', None, package_generation)}
            or not any(i['role'] == 'release' and i['sha256'] == digest for i in doc['inputs'])):
        raise ValueError('shots: pack is not from the current capture stage receipt for this release')
    outputs = {o['path']: o['sha256'] for o in doc['outputs']}
    if outputs.get(region.record(manifest)) != receipts.sha256_file(manifest):
        raise ValueError('shots: shots.json is not an output of the capture stage receipt')
    return outputs


def _check_rendering(data, row):
    """Decode a capture and require visible chart content and an inked navigation notice.

    The capture records the notice and DOM chrome boxes. Pixels must show text-like ink in the
    notice and non-uniform rendering outside all those boxes; controls alone are not Chart content.
    """
    import numpy as np
    from rasterio.errors import NotGeoreferencedWarning
    from rasterio.io import MemoryFile

    width, height = DEVICES[row['device']]
    with warnings.catch_warnings(), MemoryFile(data, ext='.png') as memory:
        warnings.simplefilter('ignore', NotGeoreferencedWarning)
        with memory.open(driver='PNG') as image:
            if image.dtypes[0] != 'uint8' or image.count not in (3, 4) or image.shape != (height, width):
                raise ValueError('shots: expected an 8-bit RGB or RGBA capture at the viewport size')
            rgb = image.read([1, 2, 3])
    def valid_box(box, minimum=(1, 1)):
        return (isinstance(box, list) and len(box) == 4 and all(type(v) is int for v in box)
                and box[0] >= 0 and box[1] >= 0 and box[2] >= minimum[0] and box[3] >= minimum[1]
                and box[0] + box[2] <= width and box[1] + box[3] <= height)

    box = row.get('notice_box')
    if not valid_box(box, NOTICE_MIN):
        raise ValueError('shots: capture has no usable navigation notice box')
    chrome = row.get('chrome_boxes')
    if not isinstance(chrome, list) or not all(valid_box(b) for b in chrome):
        raise ValueError('shots: capture has no usable chrome_boxes list')
    x, y, w, h = box
    light = _lstar(rgb)
    notice = light[y:y + h, x:x + w]
    ink = np.abs(notice - np.median(notice)) > 25  # lettering against its panel
    if not 0.02 <= ink.mean() <= 0.6:
        raise ValueError('shots: capture shows no navigation notice text in its notice box')
    chart = np.ones(light.shape, dtype=bool)
    chart[y:y + h, x:x + w] = False
    for cx, cy, cw, ch in chrome:
        chart[cy:cy + ch, cx:cx + cw] = False
    if chart.mean() < 0.25:
        raise ValueError('shots: chrome covers the Chart')
    rest = light[chart]
    packed = (rgb[0].astype('uint32') << 16) | (rgb[1].astype('uint32') << 8) | rgb[2]
    colours = np.unique(packed[chart]).size
    contrast = chart & (np.abs(light - np.median(rest)) > 3)
    if contrast.sum() < 0.002 * chart.sum() or colours < 8:
        raise ValueError('shots: capture shows no rendered Chart content')
    # Canvas labels are not in the DOM chrome inventory. A lone gap label and
    # its halo on an otherwise flat chart can pass both the density and colour
    # tests, but do not show enough of the chart to review. Trim outliers and
    # allow a narrow coast/contour to qualify if it spans either viewport axis.
    y_ink, x_ink = np.nonzero(contrast)
    x_min, x_max = np.percentile(x_ink, [1, 99])
    y_min, y_max = np.percentile(y_ink, [1, 99])
    if x_max - x_min < width / 5 and y_max - y_min < height / 5:
        raise ValueError('shots: capture shows no rendered Chart content')


def _shots(region, manifest, digest, release, out_dir, package_generation):
    doc = _json(manifest)
    if doc.get('release_sha256') != digest:
        raise ValueError('release_sha256: screenshot pack refers to another release')
    if doc.get('renderer') != 'mb08-chart' or type(doc.get('shots')) is not list:
        raise ValueError('shots: expected labelled MB-08 Chart evidence')
    outputs = _capture_outputs(region, manifest, digest, package_generation)
    photos, seen, hashes = [], set(), set()
    lo, hi = release['minzoom'], release['maxzoom']
    cameras = sorted({z for z in (lo, 10, 13, 15, hi) if lo <= z <= hi})
    center = doc.get('center')
    w, s, e, n = release['bounds']
    if (doc.get('cameras') != cameras or not isinstance(center, list) or len(center) != 2
            or not w <= center[0] <= e or not s <= center[1] <= n):
        raise ValueError('shots: missing fixed release cameras or camera outside release')
    expected = {(z, t, d) for z in cameras for t in THEMES for d in DEVICES}
    (out_dir / 'shots').mkdir()
    for row in doc['shots']:
        z, t, d = key = (row['zoom'], row['theme'], row['device'])
        relative = f'shots/{t}-{d}-z{z}.png'
        if (key not in expected or key in seen or row['path'] != relative or row['viewport'] != DEVICES[d]
                or row.get('navigation_visible') is not True):
            raise ValueError('shots: invalid, duplicate or unlabelled camera/theme/device shot')
        path = package.artifact_path(manifest.parent, relative)
        data = path.read_bytes()
        sha = receipts.sha256_bytes(data)
        if (row['sha256'] != sha or data[:16] != b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR'
                or list(struct.unpack_from('>II', data, 16)) != DEVICES[d]):
            raise ValueError('shots: bytes, format or viewport differs from the shot inventory')
        if outputs.get(region.record(path)) != sha or sha in hashes:
            raise ValueError('shots: capture is not a distinct output of the capture stage receipt')
        _check_rendering(data, row)
        (out_dir / relative).write_bytes(data)
        photos.append(row)
        seen.add(key)
        hashes.add(sha)
    if seen != expected:
        raise ValueError('shots: missing camera/theme/device combinations')
    return {'renderer': doc['renderer'], 'center': center, 'cameras': cameras, 'entries': photos}


def _narrative_row(region, digest, target):
    """One consumable localfeed row. The queue owner alone appends it (R8 feeder)."""
    key = f'map-{region}-qa-{digest}'
    body = (f'Read ONLY {target / "qa.json"}. Write {target.parent.parent / "qwen" / digest / "qwen.md"}. '
            'Create its parent directory if needed. Start with Review required — non-blocking narrative. '
            'Report observations from the metrics only. Do not change QA, approve anything or infer missing measurements.')
    if any(c in body for c in '\t\r\n'):
        raise ValueError('invalid localfeed path')
    return f'{key}\tskippercast\tLocal: narrative relief QA for {region} (review required)\t{body}\n'


def code_files():
    """The exact code inputs used by both the QA producer and rebuild planner."""
    return [('qa.py', Path(__file__)), ('pmtiles_reader', Path(read_tiles.__code__.co_filename)),
            ('stage_regions', Path(stage_regions.__file__)),
            ('relief_tiles', Path(relief_tiles.__file__)),
            ('contour_contract', Path(__file__).parent.parent / 'platform/depth_contours.py')]


def main(argv=None):
    parser = package.stage_parser('qa')
    parser.add_argument('--generation', required=True)
    parser.add_argument('--release-sha256', required=True, help='expected exact package hash')
    for flag in ('elevation', 'contributor', 'shots'):
        parser.add_argument(f'--{flag}', type=Path, required=True)
    parser.add_argument('--support', type=Path, help='mosaic support_class.tif; absent means no measured cells')
    parser.add_argument('--fine-proof', action='append', nargs=2, metavar=('ZOOM', 'PATH'), default=[])
    parser.add_argument('--upstream', action='append', required=True, help='public evidence producer stage[:scope]')
    args = parser.parse_args(argv)
    try:
        if not all(package.is_sha256(v) for v in (args.generation, args.release_sha256)):
            raise ValueError('invalid release generation or sha256')
        region = package.stage_region(args.out, args.region, 'qa')
        refs = [receipts.Ref('package'), *(receipts.Ref.parse(v) for v in args.upstream)]
        if receipts.Ref('contours') not in refs:
            refs.append(receipts.Ref('contours'))  # the contour stage's output is the contour evidence
        if (len(set(refs)) != len(refs) or any(r.scope not in (None, 'public') or
                r.stage in {'qa', 'envelope', 'publish'} for r in refs)):
            raise ValueError('QA needs unique public evidence producer receipts')
        fine_paths = {int(z): Path(p) for z, p in args.fine_proof}
        if len(fine_paths) != len(args.fine_proof) or fine_paths.keys() - {16, 17}:
            raise ValueError('fine evidence takes at most one raster per z16 or z17')
        root = repo_root()
        facts = stage_regions.read(region.id, root)
        require_pair = facts is not None and facts.group == 'central' and not facts.terrain_only
    except (ValueError, OSError) as exc:
        parser.error(str(exc))
    gen = args.generation
    release_rel = f'release/{gen}/release.json'
    contract = root / 'regions' / region.id / 'region.json'
    evidence = {'elevation': args.elevation, 'contributor': args.contributor,
                **{f'proof_z{z}': p for z, p in fine_paths.items()}}
    if args.support:
        evidence['support'] = args.support
    inputs = {**evidence, 'contours': region.dir / CONTOURS, 'shots': args.shots, 'region': contract}
    if require_pair:
        inputs['contours_overview'] = region.dir / OVERVIEW
    current = {}

    def plan(upstream):
        current.update(upstream)
        return receipts.Plan([receipts.Input(path, role) for role, path in inputs.items()],
                             params={'release_generation': gen, 'release_sha256': args.release_sha256})

    def build(out_dir):
        pending = receipts.read_receipt(region.receipt_path('qa'))
        if pending is None:
            raise ValueError('QA attempt has no receipt')
        pin = {row['role']: row['sha256'] for row in pending['inputs']}
        upstream = current['package']
        raw = package.artifact_path(region.dir, release_rel).read_bytes()
        digest = receipts.sha256_bytes(raw)
        if (upstream['generation'] != gen or digest != args.release_sha256 or not any(
                r['path'] == release_rel and r['sha256'] == digest for r in upstream['outputs'])):
            raise ValueError('release_sha256: release does not match the current package receipt and expected hash')
        release = package.decode_document(raw)
        if (release.get('schema'), release.get('region'), release.get('generation')) != (package.RELEASE_SCHEMA, region.id, gen):
            raise ValueError('release_sha256: wrong release identity')
        layers = package.release_layers(release)
        for row in layers:
            if package.layer_record(region.dir, row['path']) != row:
                raise ValueError(f'layer_sha256: {row["path"]} does not match release')
        mosaic, tile = _bind_evidence(region, upstream, next(r for r in layers if r['path'] == package.ARCHIVE),
                                      {role: (region.record(path), pin[role]) for role, path in evidence.items()})
        shore = _shore_water(region, tile)
        contour_pins = {CONTOURS: pin['contours']}
        if require_pair:
            contour_pins[OVERVIEW] = pin['contours_overview']
        _bind_contours(current['contours'], contour_pins, mosaic)
        bounds = _json(contract)['bounds']
        metrics, failures = {}, []
        sources = release.get('sources')
        metrics['sources_all_public'] = bool(release.get('private') is False and isinstance(sources, list) and sources
            and all(s.get('rights_class') == 'public' and s.get('rights', {}).get('public_display') == 'allowed' for s in sources))
        if not metrics['sources_all_public']:
            failures.append('sources_all_public')
        else:
            import rasterio

            contour_doc = _json(package.artifact_path(region.dir, CONTOURS))
            counts = contour_counts(
                contour_doc, region.id,
                required_path=CONTOURS if require_pair else None)
            key = ('contour_count_by_depth_m' if contour_doc['provenance'].get('set') == dc.M_V1
                   else 'contour_count_by_interval_ft')
            metrics[key] = counts
            if require_pair:
                overview_doc = _json(package.artifact_path(region.dir, OVERVIEW))
                if (dc.M_V1 in (overview_doc.get('provenance', {}).get('set'), contour_doc['provenance'].get('set'))
                        and (overview_doc.get('provenance', {}).get('set') != contour_doc['provenance'].get('set')
                             or overview_doc.get('provenance', {}).get('contours') != contour_doc['provenance'].get('contours'))):
                    raise ValueError('contours overview does not match full contour set and style')
                contour_counts(overview_doc, region.id, required_path=OVERVIEW)
            paths = {row['path'] for row in layers}
            if DETAIL not in paths:
                raise ValueError('measured_label_uncertified_cells: release has no detail layer')
            with ExitStack() as stack:
                elevation, contributor = (stack.enter_context(rasterio.open(p)) for p in (args.elevation, args.contributor))
                support = stack.enter_context(rasterio.open(args.support)) if args.support else None
                for grid in (contributor, support):
                    if grid is not None and (grid.shape, grid.crs, grid.transform) != (elevation.shape, elevation.crs, elevation.transform):
                        raise ValueError('mosaic evidence grids are not aligned')
                fine = {z: stack.enter_context(rasterio.open(p)) for z, p in fine_paths.items()}
                raster, failures = _raster_metrics(package.artifact_path(region.dir, package.ARCHIVE),
                                                    release, bounds, elevation, contributor, fine,
                                                    water=shore[0] if shore else None)
                if shore:
                    raster['shore_water']['sha256'] = shore[1]
                metrics.update(raster)
                detail = _collection(region.dir, DETAIL, region.id)
                metrics['measured_label_uncertified_cells'] = _detail_count(detail, elevation, support)
                if metrics['measured_label_uncertified_cells']:
                    failures.append('measured_label_uncertified_cells')
            if 'navigation_archive' in raster:
                metrics['not_for_navigation'] = release.get('disclaimer') == package.DISCLAIMER and raster['navigation_archive']
                if not metrics['not_for_navigation']:
                    failures.append('not_for_navigation')
        photos = _shots(region, args.shots, digest, release, out_dir, gen)
        # Catch evidence drift during QA; the envelope will independently rehash all release layers.
        for role, path in inputs.items():
            if receipts.sha256_file(path) != pin[role]:
                raise ValueError(f'{role}: input changed during QA')
        doc = dict(schema='sc-relief-qa/1', status='FAIL' if failures else 'PASS', region=region.id,
                   generation=gen, release_sha256=digest, metrics=metrics, failures=failures,
                   shots=photos,
                   narrative={'review_required': True, 'blocking': False, 'queue_row': 'localfeed.tsv'})
        (out_dir / 'qa.json').write_bytes(receipts.canonical(doc))
        if failures:
            raise ValueError(', '.join(failures))
        (out_dir / 'localfeed.tsv').write_text(_narrative_row(region.id, digest, region.dir / 'qa' / gen), encoding='utf-8')
        return metrics

    code = receipts.stage_digest(code_files())
    run = receipts.StageRun(region, 'qa', build, code, upstream=refs, plan=plan, target=f'qa/{gen}')
    result = receipts.run_stage(run)
    print(result.line())
    return result.exit_code
