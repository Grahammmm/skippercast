"""R5b: trace the eligible selection into a disjoint, unpublished ft-v2 pair."""
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
import contextlib
from importlib.util import module_from_spec, spec_from_file_location
import json
import logging
import math
from multiprocessing import get_context
import os

from skippercast.relief import contour_detail, stage_regions
from skippercast.paths import repo_root
from skippercast.platform import contour_reference, depth_contours as dc
from skippercast.platform.contracts import atomic_json, load_catalogs, load_region, owner_display_cleared
from skippercast.relief import package, receipts, render_config

UPSTREAM = ('select', 'mosaic:public')
TARGET = 'layers/contours'
SCRIPT = 'scripts/build_depth_contours.py'
CODE_FILES = (SCRIPT, 'scripts/preflight_native_grid.py', 'skippercast.platform.depth_contours',
              'skippercast.platform.contracts', 'skippercast.relief.package', 'skippercast.style',
              'skippercast.relief.render_config', 'skippercast.relief.stage_regions',
              'skippercast.relief.contour_detail', 'skippercast.platform.contour_reference')
MOSAIC = 'mosaic/public'

# Morro Bay's measured 10 m lattice is 130,452,268 cells. Larger regions that
# exceed this cap need to be split or use a future windowed trace.
CONTOUR_MAX_CELLS = 160_000_000
# A 7.68M-cell trace with two contributors and a feathered seam used ~57 B/cell
# of peak RSS above baseline; round up with at least 25% headroom.
TRACE_BYTES_PER_CELL = 80
MEMORY_FRACTION = 0.5
# ft-v3 traces one selected grid per process (spawned, like the tile bakes). A 1 m CoNED grid peaked at
# ~3.1 GB RSS in one process (outer-islands-borderland, 12-09); budget 4 GiB per worker.
CONTOUR_WORKERS = 6
CONTOUR_WORKERS_ENV = 'SKIPPERCAST_RELIEF_CONTOUR_WORKERS'
CONTOUR_WORKER_BYTES = 4 * 2**30


def _mem_available():
    """Return Linux MemAvailable in bytes, or None if it cannot be read."""
    try:
        with open('/proc/meminfo', encoding='ascii') as meminfo:
            for line in meminfo:
                if line.startswith('MemAvailable:'):
                    value, unit = line.split()[1:]
                    kib = int(value)
                    return kib * 1024 if unit == 'kB' and kib >= 0 else None
    except (OSError, ValueError):
        pass
    return None


def _admit_trace(cells):
    if cells > CONTOUR_MAX_CELLS:
        raise ValueError('contour mosaic exceeds the cell budget; use a smaller region window '
                         f'({cells:,} cells > {CONTOUR_MAX_CELLS:,} cells)')
    need = cells * TRACE_BYTES_PER_CELL
    available = _mem_available()
    if available is None:
        raise receipts.Held('contour trace cannot determine MemAvailable from /proc/meminfo')
    if need > MEMORY_FRACTION * available:
        raise receipts.Held(f'contour trace needs ~{need / 2**30:.2f} GiB, '
                            f'only {available / 2**30:.2f} GiB available '
                            f'({MEMORY_FRACTION:.0%} usable for the trace)')
    return available


def producer(script=None):
    spec = spec_from_file_location('build_depth_contours', script or repo_root() / SCRIPT)
    if spec is None or spec.loader is None:
        raise receipts.ReceiptError('contour producer not found in the checkout')
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def attested(ctx, key, relative):
    if not any(r['path'] == relative for r in ctx.upstream[key]['outputs']):
        raise receipts.ReceiptError(f'{key} does not attest {relative}')
    return ctx.region.dir / relative


def read(path):
    return json.loads(path.read_bytes())


def _metadata_refusal(source):
    if package._MBARI.search(package._lineage(source)):
        return 'MBARI lineage'
    rights = source.get('rights') or {}
    license_id = rights.get('license')
    if not isinstance(license_id, str) or not license_id.strip():
        return 'licence mismatch'
    # Same rule as the release policy (package._UNKNOWN_LICENSE): an unreviewed licence term is accepted only
    # where the owner's recorded G display decision clears the source.
    if license_id.strip().lower() in package._UNKNOWN_LICENSE and not owner_display_cleared(rights):
        return 'licence mismatch'
    return None


def add_arguments(parser):
    parser.add_argument('--set', choices=('v3', dc.M_V1), help='Opt into native metre contours instead of the legacy set.')


def plan(ctx):
    root = repo_root()
    if (ctx.region.dir / TARGET).resolve().is_relative_to(root.resolve()):
        raise receipts.ReceiptError('contour output must be outside the work tree')
    tool = producer()
    region = load_region(ctx.region.id, root)
    _, sources = load_catalogs(root)
    table = attested(ctx, 'select', 'select/sources.json')
    table_doc = read(table)
    rows = table_doc['sources']
    by_id = {r['id']: r for r in rows}
    native = read(attested(ctx, 'select', 'select/native.json'))
    if (table_doc['scope'] != 'public' or table_doc['schema_version'] != 1 or len(by_id) != len(rows)
            or any(row != by_id.get(row['id']) for row in native)):
        raise receipts.ReceiptError('inconsistent public selection manifests')
    manifest_path = attested(ctx, 'mosaic.public', f'{MOSAIC}/manifest.json')
    manifest = read(manifest_path)
    config = root / 'regions' / ctx.region.id / 'region.json'
    if (manifest['segment'] != ctx.region.id or manifest['region_sha256'] != receipts.sha256_file(config)
            or manifest['source_table_sha256'] != receipts.sha256_file(table)
            or manifest['units'] != 'm' or manifest['value_convention'] != 'elevation_positive_up'
            or {r['id']: r['sha256'] for r in manifest['sources']} != {r['id']: r['sha256'] for r in rows}):
        raise receipts.ReceiptError('mosaic does not match the current region and source selection')
    for name in ('elevation', 'contributor'):
        relative = f'{MOSAIC}/{name}.tif'
        attested(ctx, 'mosaic.public', relative)
        pin = next(r['sha256'] for r in ctx.upstream['mosaic.public']['outputs'] if r['path'] == relative)
        if manifest['outputs'][name]['sha256'] != pin:
            raise receipts.ReceiptError(f'mosaic manifest does not pin {name}')
    inputs = [receipts.Input(config, 'region'), receipts.Input(root / 'catalog/sources.json', 'registry')]
    entries, refused = [], []
    mosaic_rows = {r['id']: r for r in manifest['sources']}
    input_pins = {r['path']: r['sha256'] for r in ctx.upstream['select']['inputs']}
    for row in rows:
        ident, tile = row['source_id'], row['id']
        reason = tool.public_refusal(ident, region, sources, selected=True)
        if row['rights_class'] != 'public':
            reason = 'not a public selector row'
        elif reason is None:
            reason = _metadata_refusal(sources[ident])
        if reason:
            refused.append({'source_id': ident, 'selection_id': tile, 'reason': reason})
            continue
        value = row['path']
        if not isinstance(value, str) or '://' in value or value.startswith('/vsi'):
            raise receipts.ReceiptError('expected a local TIFF')
        grid = table.parent / value
        if grid.is_relative_to('/mnt/privatevault') or grid.suffix.lower() not in ('.tif', '.tiff'):
            raise receipts.ReceiptError('expected an admitted local TIFF')
        grid = grid.resolve()
        if grid.is_relative_to('/mnt/privatevault'):
            raise receipts.ReceiptError('expected an admitted local TIFF')
        sidecar = grid.with_name('sidecar.json') if row.get('support_path') is not None else None
        side_pin = input_pins.get(ctx.region.record(sidecar)) if sidecar is not None else None
        if sidecar is not None and side_pin is None:
            raise receipts.ReceiptError(f'{ident}: select receipt does not bind the original sidecar')
        # A normalised grid's support raster says which cells are measured rather than interpolated; native
        # detail is granted only there, so the raster must be a local file pinned by the selection row.
        support = None
        if sidecar is not None:
            value = row['support_path']
            support_pin = row.get('support_sha256')
            if (not isinstance(value, str) or '://' in value or value.startswith('/vsi')
                    or not isinstance(support_pin, str) or not dc.SHA256.fullmatch(support_pin)):
                raise receipts.ReceiptError(f'{ident}: selection row does not pin a local support raster')
            support = (table.parent / value).resolve()
            if support.is_relative_to('/mnt/privatevault') or not support.is_file():
                raise receipts.ReceiptError(f'{ident}: expected an admitted local support raster')
            if receipts.sha256_file(support) != support_pin:
                raise receipts.ReceiptError(f'{ident}: support raster hash differs from the selection')
        # R4 retains the winning code but runs on mixed source vertical references. Do not admit
        # edited offsets or reinterpret its samples as one shared vertical datum.
        if row['vertical_offset_m'] != 0 or mosaic_rows[tile]['vertical_offset_m'] != 0:
            raise receipts.ReceiptError(f'{ident}: unexpected mosaic vertical offset')
        inputs.append(receipts.Input(grid, f'grid:{tile}'))
        if sidecar is not None and support is not None:
            inputs.append(receipts.Input(sidecar, f'sidecar:{tile}'))
            inputs.append(receipts.Input(support, f'support:{tile}'))
        entries.append((row, grid, sidecar, side_pin, support))
    ctx.contour_job = (tool, region, sources, entries, {r['id'] for r in native}, manifest, manifest_path.parent)
    version, tokens = render_config.resolve_style(ctx.region.id)
    params = {'set': dc.FT_V2, 'refused_sources': refused}
    ctx.contour_view = tokens.view('contours') if tokens is not None else None
    ctx.contour_metre = getattr(ctx.args, 'set', None) == dc.M_V1
    if ctx.contour_metre and ctx.contour_view is None:
        raise receipts.ReceiptError('m-v1 requires a kit render style')
    ctx.contour_prior = None
    if ctx.contour_metre:
        prior = root / 'catalog/depth-contours' / (ctx.region.id + '.geojson')
        if prior.is_symlink() or prior.resolve() != prior:
            raise receipts.ReceiptError('expected a local contour catalogue file')
        if prior.is_file():
            previous = read(prior)
            if previous['provenance'].get('set') == dc.M_V1:
                # A released metre chart is this stage's own output, so refitting against it does not reproduce
                # it. Fit against the feet chart the release was fitted against, saved when it was released.
                try:
                    saved = contour_reference.previous_source(root, ctx.region.id)
                except ValueError as exc:
                    raise receipts.ReceiptError(f'released metre contours: {exc}') from exc
                if saved is not None:
                    prior, previous = saved, read(saved)
                    if previous['provenance'].get('set') != dc.FT_V3:
                        raise receipts.ReceiptError('the saved previous chart is not a feet chart')
            inputs.append(receipts.Input(prior, 'previous-contours'))
            meta = previous['provenance']
            if meta.get('set') in (dc.FT_V3, dc.M_V1):
                if meta.get('region_id') != region['id'] or meta.get('bounds') != region['bounds']:
                    raise receipts.ReceiptError('previous contours do not match this region')
                ctx.contour_prior = previous
    if ctx.contour_view is not None:
        digest = ctx.contour_view.digest('contours')
        entry = read(render_config.repo_root() / 'style/index.json')['versions'][version]
        ctx.contour_style = {'built_with': version, 'sha256': entry['sha256'], 'contours': digest}
        params.update(set=dc.M_V1 if ctx.contour_metre else dc.FT_V3, contours=digest,
                      fit_whole_line=ctx.contour_metre or ctx.region.id in WHOLE_LINE_BUDGET_REGIONS)
    return receipts.Plan(inputs, params)


def mosaic_samples(elevation, contributor, feather):
    """A winning contributor cannot attribute values changed using its neighbours."""
    import numpy as np
    from scipy.ndimage import distance_transform_edt

    values = elevation.read(1, masked=True).filled(np.nan)
    codes = contributor.read(1, masked=True).filled(0)
    valid = np.isfinite(values) & (values < 0) & (values >= -3000) & (codes > 0)
    if feather:
        seams = np.zeros(codes.shape, dtype=bool)
        for a, b in ((np.s_[:, :-1], np.s_[:, 1:]), (np.s_[:-1, :], np.s_[1:, :])):
            edge = (codes[a] != codes[b]) & (codes[a] > 0) & (codes[b] > 0)
            seams[a] |= edge
            seams[b] |= edge
        if seams.any():
            valid &= (distance_transform_edt(~seams) + 0.5) * dc.V2_CELL_M >= feather
    return values, codes, valid


def native_blocks(tool, grid, lattice, offset, block):
    """Whole native-water blocks only, read in strips; no resampling or infilling."""
    import numpy as np
    from rasterio.windows import Window, from_bounds

    col, row, n = offset
    _, _, width, height = lattice
    coverage = from_bounds(*grid.bounds, transform=block)
    x, y = max(0, int(np.floor(coverage.col_off))), max(0, int(np.floor(coverage.row_off)))
    end_x = min(width, int(np.ceil(coverage.col_off + coverage.width)))
    end_y = min(height, int(np.ceil(coverage.row_off + coverage.height)))
    if x >= end_x:
        return
    for top in range(y, end_y, tool.STRIP_BLOCKS):
        bottom = min(top + tool.STRIP_BLOCKS, end_y)
        h, w = bottom - top, end_x - x
        window = Window(col + x * n, row + top * n, w * n, h * n)
        data = grid.read(1, window=window, boundless=True, masked=True).astype('float64').filled(np.nan)
        data[(data >= 0) | (data < -3000)] = np.nan
        yield np.s_[top:bottom, x:end_x], -data.reshape(h, n, w, n).mean(axis=(1, 3)) * dc.FEET_PER_M


def trace(job):
    import numpy as np
    from pyproj import Transformer
    from rasterio.transform import Affine

    tool, region, sources, entries, native_ids, manifest, mosaic = job
    with tool.open_geotiff(mosaic / 'elevation.tif', normalized=True) as e, \
            tool.open_geotiff(mosaic / 'contributor.tif', normalized=True) as c:
        block, crs = e.transform, e.crs
        height, width = e.shape
        if (crs is None or not crs.is_projected or crs.linear_units != 'metre'
                or (block.a, block.b, block.d, block.e) != (dc.V2_CELL_M, 0, 0, -dc.V2_CELL_M)
                or (crs, block, e.shape) != (c.crs, c.transform, c.shape)
                or c.dtypes != ('uint16',) or e.dtypes != ('float32',)):
            raise ValueError('mosaic elevation and contributor must share the 10 m projected lattice')
        cells = height * width
        _admit_trace(cells)
        feather = manifest['seam_feather']['feather_m']
        if not 0 <= feather <= 200:
            raise ValueError('invalid mosaic seam feather')
        values, codes, valid = mosaic_samples(e, c, feather)
    code_by_id = {r['id']: r['code'] for r in manifest['sources']}
    if len(set(code_by_id.values())) != len(code_by_id) or not set(np.unique(codes)) <= {0, *code_by_id.values()}:
        raise ValueError('mosaic contributor codes are missing or ambiguous')
    lattice = (block.c, block.f, width, height)
    xy = Transformer.from_crs(crs, 'EPSG:4326', always_xy=True)
    inside = tool.inside_blocks(xy, lattice, region['bounds'], dc.V2_CELL_M)
    depth = np.full((height, width), np.nan, dtype='float32')
    owner = np.full(depth.shape, -1, dtype='int32')
    identities, aligned, fallback = {}, {}, []
    code_to_owner = {code_by_id[row['id']]: i for i, (row, *_paths) in enumerate(entries)}
    for i, (row, path, sidecar, side_pin, support) in enumerate(entries):
        ident = row['source_id']
        source = sources[ident]
        datum = source.get('vertical_datum')
        if receipts.sha256_file(path) != row['sha256']:
            raise ValueError(f'{ident}: selected grid hash changed')
        if support is not None and receipts.sha256_file(support) != row['support_sha256']:
            raise ValueError(f'{ident}: selected support raster hash changed')
        with tool.open_geotiff(path, normalized=True) as grid:
            original, declared = row.get('original_sha256') or row['sha256'], datum
            if sidecar is not None:
                if receipts.sha256_file(sidecar) != side_pin:
                    raise ValueError(f'{ident}: selected sidecar hash changed')
                original, _, declared = tool.normalized_identity(ident, grid, sidecar, datum)
            if row['vertical_datum'] not in ('unstated', declared):
                raise ValueError(f'{ident}: selected datum differs from the reviewed original')
            identities[i] = original, declared or dc.UNVERIFIED_DATUM
            if row['id'] not in native_ids:
                continue
            try:
                if (grid.crs != crs or grid.transform.b or grid.transform.d or grid.transform.a <= 0
                        or grid.transform.e >= 0 or row['value_convention'] != 'elevation_positive_up'):
                    raise ValueError('not on the mosaic lattice')
                offset = tool.native_offsets(grid, lattice, dc.V2_CELL_M)
            except ValueError:
                fallback.append({'source_id': ident, 'selection_id': row['id'], 'reason': 'native grid not aligned to mosaic'})
                continue
            aligned[i] = offset, grid.res[0]
            for part, data in native_blocks(tool, grid, lattice, offset, block):
                take = (owner[part] < 0) & inside[part] & np.isfinite(data)
                owner[part][take], depth[part][take] = i, data[take]
    native_water = owner >= 0
    # Refused contributors cannot create a contour or affect an admitted tile at a feathered seam.
    lookup = np.full(65536, -1, dtype='int32')
    for code, i in code_to_owner.items():
        lookup[code] = i
    eligible = lookup[codes]
    gaps = ~native_water & inside & valid & (eligible >= 0)
    owner[gaps], depth[gaps] = eligible[gaps], -values[gaps] * dc.FEET_PER_M
    runs, listed = defaultdict(list), {}
    for i in np.unique(owner[owner >= 0]):
        row, path, _, _, support = entries[i]
        ident, (original, datum) = row['source_id'], identities[i]
        src = sources[ident]
        entry = listed.setdefault(ident, {'source_id': ident, 'name': src['name'], 'url': src['documentation_url'],
                                          'attribution': src['rights']['attribution'], 'survey_date': dc.selected_survey_date(src),
                                          'vertical_datum': datum, 'native_cell_m': None, 'supported_blocks': 0,
                                          'original_sha256s': set()})
        if datum != entry['vertical_datum']:
            raise ValueError(f'{ident}: selected tiles disagree on vertical datum')
        mine = owner == i
        entry['supported_blocks'] += int(mine.sum())
        entry['original_sha256s'].add(original)
        detail, reviewed = None, src.get('native_resolution_m')
        if i in aligned and type(reviewed) in (int, float) and 0 < reviewed <= dc.V2_NATIVE_MAX_CELL_M:
            offset, cell = aligned[i]
            if cell <= dc.V2_NATIVE_MAX_CELL_M and (native_cover := mine & native_water).any():
                with tool.open_geotiff(path, normalized=True) as grid, contextlib.ExitStack() as stack:
                    measured = stack.enter_context(tool.open_geotiff(support, normalized=True)) if support is not None else None
                    detail = tool.v2_native(grid, offset, native_cover, None, measured)
                # Native detail only where measured support exists; claim the cell size only if some did.
                if detail is not None and detail[2] is not None:
                    entry['native_cell_m'] = max(cell, reviewed, entry['native_cell_m'] or 0)
        rr, = np.nonzero(mine.any(axis=1))
        cc, = np.nonzero(mine.any(axis=0))
        y, x = rr[0], cc[0]
        box = np.s_[y:rr[-1] + 1, x:cc[-1] + 1]
        own = np.where(mine[box], depth[box], np.nan)
        for d, start, stop, _, lines in tool.v2_contour_runs(own, block @ Affine.translation(x, y), detail, xy, None):
            runs[ident, d, start, stop].extend(lines)
    if not listed:
        raise receipts.Held('no eligible source contributes valid water inside the region')
    features = []
    for (ident, d, start, stop), lines in runs.items():
        entry = listed[ident]
        suffix = '-native' if start >= dc.V2_NATIVE_ZOOM else '-overview' if stop is not None else ''
        features.append({'type': 'Feature', 'id': f'{ident}-{d}ft{suffix}',
                         'geometry': {'type': 'MultiLineString', 'coordinates': lines},
                         'properties': {'kind': 'contour', 'source_id': ident, 'depth_ft': d, 'minzoom': start,
                                        'index': d in dc.V2_INDEX_FT, 'estimated': True,
                                        'survey_date': entry['survey_date'], 'vertical_datum': entry['vertical_datum'],
                                        **({'maxzoom': stop} if stop is not None else {})}})
    for entry in listed.values():
        hashes = sorted(entry.pop('original_sha256s'))
        entry['sha256'] = hashes[0]
        if len(hashes) > 1:
            entry['original_sha256s'] = hashes
    provenance = {'region_id': region['id'], 'bounds': region['bounds'], 'units': 'ft', 'set': dc.FT_V2,
                  'intervals': dc.v2_intervals(), 'index_depths_ft': list(dc.V2_INDEX_FT),
                  'shelf_limit_ft': dc.V2_SHELF_LIMIT_FT, 'cell_m': dc.V2_CELL_M, 'horizontal_crs': str(crs),
                  'features': len(features), 'sources': list(listed.values()), 'coordinate_decimals': tool.V2_DECIMALS,
                  'sources_omitted': dc.omitted_selected_sources({row['source_id'] for row, *_ in entries}, sources, listed),
                  'method': 'Native water blocks first, then attributed 10 m mosaic gaps outside blended seams.',
                  'limitations': 'Estimated display contours. Not for navigation. No datum conversion.'}
    return {'type': 'FeatureCollection', 'schema_version': dc.SCHEMA_VERSION, 'features': features,
            'provenance': provenance}, {'native_fallbacks': fallback, 'mosaic_gap_blocks': int(gaps.sum())}


SPACING_MAP = 'native_resolution_m_by_original_sha256'


def reviewed_spacing(source, original):
    """The reviewed original grid spacing ft-v3 contours need, or None (the tile's contours are withheld)."""
    if SPACING_MAP in source:
        reviewed = source[SPACING_MAP]
        native = (reviewed.get(original) if isinstance(reviewed, dict)
                  and 'native_resolution_m' not in source else None)
    else:
        native = source.get('native_resolution_m')
    if isinstance(native, (int, float)) and not isinstance(native, bool) and 0 < native < math.inf:
        return native
    return None


def _contour_workers(jobs):
    """Processes for the per-grid ft-v3 traces: SKIPPERCAST_RELIEF_CONTOUR_WORKERS, else up to
    CONTOUR_WORKERS, never more than the grids or than half of MemAvailable at CONTOUR_WORKER_BYTES each."""
    value = os.environ.get(CONTOUR_WORKERS_ENV, '').strip()
    if value and (not value.isdigit() or int(value) < 1):
        raise ValueError(f'{CONTOUR_WORKERS_ENV} must be a whole number of at least 1, got {value!r}')
    wanted = int(value) if value else min(CONTOUR_WORKERS, os.cpu_count() or 1)
    available = _mem_available()
    room = 1 if available is None else max(1, int(MEMORY_FRACTION * available) // CONTOUR_WORKER_BYTES)
    return max(1, min(wanted, room, jobs))


_WORKER = {}


def _contour_worker_init(script, style_root, version, digest):
    """A style view cannot be pickled: a spawned worker reloads the same version and proves the digest.
    The parent names its own producer file and style directory, so both come from the stage's checkout."""
    from skippercast import style

    view = style.load(version, root=style_root).view('contours')
    if view.digest('contours') != digest:
        raise receipts.ReceiptError('contour worker loaded a different contour style than the stage')
    _WORKER.update(tool=producer(script), view=view)


def _trace_v3_worker(item):
    region, source, native_ids, entry, metre = item
    return _trace_v3_grid(_WORKER['tool'], _WORKER['view'], region, source, native_ids, entry, metre=metre)


def _trace_v3_grid(tool, view, region, source, native_ids, entry, *, metre=False):
    """One selected grid's ft-v3 lines and measured outline; independent of every other grid."""
    row, path, sidecar, side_pin, support = entry
    ident = row['source_id']
    convention = row['value_convention']
    if convention not in ('elevation_positive_up', 'depth_positive_down'):
        raise ValueError(f'{ident}: unknown value_convention {convention!r}')
    if receipts.sha256_file(path) != row['sha256']:
        raise ValueError(f'{ident}: selected grid hash changed')
    with tool.open_geotiff(path, normalized=True) as grid, contextlib.ExitStack() as stack:
        original, datum = row.get('original_sha256') or row['sha256'], source.get('vertical_datum')
        measured = None
        if sidecar is not None:
            if receipts.sha256_file(sidecar) != side_pin or receipts.sha256_file(support) != row['support_sha256']:
                raise ValueError(f'{ident}: selected sidecar or support hash changed')
            original, _, datum = tool.normalized_identity(ident, grid, sidecar, datum)
            tool.verify_support_binding(ident, sidecar, support)
            measured = stack.enter_context(tool.open_geotiff(support, normalized=True))
        if row['vertical_datum'] not in ('unstated', datum):
            raise ValueError(f'{ident}: selected datum differs from the reviewed original')
        common = {'source_id': ident, 'survey_date': dc.selected_survey_date(source),
                  'vertical_datum': datum or dc.UNVERIFIED_DATUM}
        certified = (row['id'] in native_ids and row.get('support_class_cap') == 3
                     and (row.get('max_zoom') or 0) >= 16)
        # The selection/sidecar checks above bind the original identity. A normalized
        # tile's resolution describes its output pixels, not the original sampling.
        native = reviewed_spacing(source, original)
        if (metre and native is None and ident in tool.CONED_NATIVE and sidecar is None
                and row.get('resolution_m') == 1 and row.get('priority_class') == 'compiled'
                and original not in source.get(SPACING_MAP, {})):
            # The selector admitted the hash-bound original product, not a normalized twin.
            # Check its lattice again; this qualifies the estimate, never measured support.
            _, cell = tool.v3_lattice(grid)
            if cell == 1:
                native = cell
        lines = list(tool.v3_grid(grid, region, view, common, native, support=measured, certified=certified,
                                  positive_down=convention == 'depth_positive_down', metre=metre))
        # Every traceable tile of a survey adds its measured water to the survey's outline, even one that crosses
        # no contour level; a tile whose contours are withheld adds nothing.
        area = tool.v3_measured_support(grid, region, view, native, support=measured, certified=certified,
                                        positive_down=convention == 'depth_positive_down')
        cell = tool.v3_lattice(grid)[1] if lines else None  # the traced cell; float noise is not a coarser grid
        if metre:
            exact = (tool.v3_measured_support(grid, region, view, native, support=measured, certified=certified,
                                             positive_down=convention == 'depth_positive_down', exact=True)
                     if measured is not None and ident not in tool.CONED_NATIVE else None)
            return common, original, native is None, lines, area, cell, exact
    return common, original, native is None, lines, area, cell


def _trace_v3_grids(job, view, *, metre=False):
    """Every grid's result in selection order: the same values for any worker count."""
    tool, region, sources, entries, native_ids, _, _ = job
    items = [(region, sources[entry[0]['source_id']], native_ids, entry, metre) for entry in entries]
    workers = _contour_workers(len(items))
    if workers == 1:
        return [_trace_v3_grid(tool, view, region, source, native_ids, entry, metre=metre)
                for region, source, native_ids, entry, metre in items]
    with ProcessPoolExecutor(workers, mp_context=get_context('spawn'), initializer=_contour_worker_init,
                             initargs=(tool.__file__, render_config.repo_root() / 'style',
                                       view.version, view.digest('contours'))) as pool:
        try:
            return list(pool.map(_trace_v3_worker, items))
        except BaseException:
            # Stop at the first refused grid in selection order, as the single-process trace does.
            pool.shutdown(wait=True, cancel_futures=True)
            raise


def trace_v3(job, view, *, metre=False):
    tool, region, sources, entries, _, _, _ = job
    listed, features, footprints = {}, [], {}
    measured_areas = []
    results = _trace_v3_grids(job, view, metre=True) if metre else _trace_v3_grids(job, view)
    for i, ((row, *_), (common, original, withheld, lines, area, cell, *exact)) in enumerate(zip(entries, results, strict=True)):
        ident = row['source_id']
        source = sources[ident]
        if withheld:
            logging.getLogger(__name__).warning(
                '%s/%s: missing or invalid reviewed original native resolution; withholding %s contours',
                ident, row['id'], dc.M_V1 if metre else dc.FT_V3)
        if area is not None:
            footprints.setdefault(ident, []).append((common['vertical_datum'], area))
        measured_areas.extend(a for a in exact if a is not None)
        if not lines:
            continue
        entry = listed.setdefault(ident, {**common, 'name': source['name'], 'url': source['documentation_url'],
                                          'attribution': source['rights']['attribution'], 'hashes': set(),
                                          'native_cell_m': cell})
        if entry['vertical_datum'] != common['vertical_datum']:
            raise ValueError(f'{ident}: selected tiles disagree on vertical datum')
        entry['hashes'].add(original)
        entry['native_cell_m'] = max(entry['native_cell_m'], cell)
        for feature in lines:
            feature['id'] += f'-{i}'
        features.extend(lines)
    for entry in listed.values():
        hashes = sorted(entry.pop('hashes'))
        entry['sha256'] = hashes[0]
        if len(hashes) > 1:
            entry['original_sha256s'] = hashes
    omitted = dc.omitted_selected_sources({row['source_id'] for row, *_ in entries}, sources, listed)
    # Only surveys that draw contours bound them: a withheld or silent survey's water is not where they continue.
    edges = [({key: listed[ident][key] for key in ('source_id', 'survey_date', 'vertical_datum')},
              [area for datum, area in areas if datum == listed[ident]['vertical_datum']])
             for ident, areas in footprints.items() if ident in listed]
    if metre:
        features = tool.metre_spacing(features, measured_areas)
    features.extend(tool.v3_survey_edges(region, view, edges))
    return tool.v3_collection(region, view, features, list(listed.values()), omitted, metre=metre)


def _json_bytes(value):
    # Same compact UTF-8 encoding as atomic_json, excluding the final LF.
    return len(json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode())


def _line_group(feature):
    p = feature['properties']
    # Keep distinct zoom ranges even if contributors to one tier turn off at
    # different zooms (e.g. only some have an eligible finer tier).
    return p['source_id'], p['tier'], p.get('depth_ft', p.get('depth_m')), p['minzoom'], p.get('maxzoom')


def _line_counts(document, original_zooms=None):
    counts = Counter()
    for feature in document['features']:
        if feature['properties'].get('kind') == 'contour':
            geometry = feature['geometry']
            key = _line_group(feature)
            if original_zooms and feature.get('id') in original_zooms:
                key = (*key[:3], original_zooms[feature['id']], key[4])
            counts[key] += (1 if geometry['type'] == 'LineString' else len(geometry['coordinates']))
    return counts


def _with_features(document, features):
    return {**document, 'features': features, 'provenance': {**document['provenance'], 'features': len(features)}}


def _budget_error(filename, size, budget):
    return receipts.ReceiptError(f'{filename} exceeds its byte budget ({size} bytes, budget {budget} bytes)')


_PAIR_NAMES = ('contours.geojson', 'contours-overview.geojson')
WHOLE_LINE_BUDGET_REGIONS = frozenset(stage_regions.declarations())
# Every declared stage region, terrain-only included: its contours stage still runs as QA evidence
# and must not stop the release chain at `contours` (main's invariant).


def _compact_morro(full, overview, budgets, sizes, view, drop_groups=False):
    """Reserve one original part per uncovered group before preferring wider parts.

    With ``drop_groups`` (the Central Coast regions) a group whose shortest whole line no longer fits is
    left out instead of failing the stage; Morro Bay keeps the refusal. Dropped groups show in the
    retention metrics.
    """
    # The ft-v3 projection keeps the original feature objects, unmodified.
    visible = {id(feature) for feature in overview['features']}
    pier = view['pier_view']['contours_tier']
    protected, candidates = {}, defaultdict(list)
    covered = set()
    overflow = next(_budget_error(name, size, cap) for name, size, cap in zip(_PAIR_NAMES, sizes, budgets)
                    if size > cap)
    for i, feature in enumerate(full['features']):
        p, geometry = feature['properties'], feature['geometry']
        if p.get('kind') == 'survey-edge' and geometry['type'] in ('LineString', 'MultiLineString'):
            # Where the measured grids stop is kept whole, like a protected contour, never thinned to fit.
            protected[i] = feature
            continue
        if p.get('kind') != 'contour' or geometry['type'] not in ('LineString', 'MultiLineString'):
            raise receipts.ReceiptError(f'{overflow}; cannot compact protected feature {feature.get("id")}')
        group = _line_group(feature)
        if (p.get('estimated') is not True or p['tier'] == pier or 'provenance' in p
                or geometry['type'] != 'MultiLineString'):
            protected[i] = feature
            covered.add(group)
            continue
        overhead = _json_bytes({**feature, 'geometry': {**geometry, 'coordinates': []}})
        for j, line in enumerate(geometry['coordinates']):
            xs, ys = zip(*line)
            span = max(max(xs) - min(xs), max(ys) - min(ys))
            candidates[group].append((-span, feature['id'], j, i, overhead + _json_bytes(line)))

    # Low-zoom groups first. Keep original feature order in the serialized pair.
    ranked = sorted((sorted(parts) for group, parts in candidates.items() if group not in covered),
                    key=lambda parts: (id(full['features'][parts[0][3]]) not in visible, parts[0][:4]))
    if not ranked and not protected:
        raise receipts.ReceiptError(f'{overflow}; no original contour lines to retain')

    # Start from exact protected output sizes; each new feature adds its encoded
    # bytes, the array comma (unless first), and any growth in the count field.
    floor_full = _with_features(full, list(protected.values()))
    floor_pair = (floor_full, dc.overview_contours(floor_full))
    used = [_json_bytes(document) + 1 for document in floor_pair]
    counts = [len(document['features']) for document in floor_pair]

    def check(index, group):
        if used[index] > budgets[index]:
            raise receipts.ReceiptError(f'{_budget_error(_PAIR_NAMES[index], used[index], budgets[index])}; '
                                        f'cannot retain group {group}')

    for k, document in enumerate(floor_pair):
        if used[k] > budgets[k]:
            groups = list(dict.fromkeys(_line_group(f) if f['properties'].get('kind') == 'contour' else f.get('id')
                                        for f in document['features']))
            check(k, f'protected {groups}')

    choices = []
    for parts in ranked:
        least = min(parts, key=lambda part: part[-1])
        _, _, _, i, cost = least
        indices = (1, 0) if id(full['features'][i]) in visible else (0,)
        adds = {k: cost + int(counts[k] > 0) + len(str(counts[k] + 1)) - len(str(counts[k])) for k in indices}
        if drop_groups and any(used[k] + adds[k] > budgets[k] for k in indices):
            continue  # this group's shortest whole line no longer fits: drop it (the retention metrics list it)
        for k in indices:
            used[k] += adds[k]
            counts[k] += 1
            check(k, _line_group(full['features'][i]))
        choices.append((parts, least, indices))
    if not choices and not protected:
        raise receipts.ReceiptError(f'{overflow}; no contour group fits the budget')

    # Share the remaining bytes among the groups, without spending a later
    # group's reserved minimum. Stable span/ID/part order breaks ties.
    remaining = [cap - size for cap, size in zip(budgets, used)]
    pending = [len(choices), sum(1 in indices for _, _, indices in choices)]
    for parts, least, indices in choices:
        ceiling = least[-1] + min(remaining[k] // pending[k] for k in indices)
        _, _, j, i, cost = next(part for part in parts if part[-1] <= ceiling)
        for k in indices:
            remaining[k] -= cost - least[-1]
            pending[k] -= 1
        feature = full['features'][i]
        geometry = feature['geometry']
        protected[i] = {**feature, 'geometry': {**geometry, 'coordinates': [geometry['coordinates'][j]]}}
    return _with_features(full, [protected[i] for i in sorted(protected)])


# Regions not yet served when the coverage fitter landed. One whole line per group (_compact_morro) kept
# only Point Arena's tip (46 of 9,050 lines); served regions keep that fitter so their reviewed bytes reproduce.
COVERAGE_FIT_REGIONS = frozenset({
    'point-arena-bodega', 'bodega-point-reyes', 'point-reyes-pigeon', 'santa-barbara-channel',
    'channel-islands-north', 'outer-islands-borderland', 'santa-monica-palos-verdes',
    'san-pedro-orange-county', 'san-diego'})
_CELL_DEGREES = 0.05


def _coverage_cell(line):
    """The 0.05-degree latitude/longitude cell of a line's bounding-box midpoint. Longitude matters on
    east-west coasts (Santa Barbara Channel, the islands), where latitude bands alone collapse."""
    xs, ys = zip(*((point[0], point[1]) for point in line))
    return (math.floor((min(ys) + max(ys)) / (2 * _CELL_DEGREES)),
            math.floor((min(xs) + max(xs)) / (2 * _CELL_DEGREES)))


def _line_length(line):
    """A lon/lat line's length in degrees of latitude, longitude scaled at each segment's latitude: a ranking
    key, not a survey distance."""
    return sum(math.hypot((x2 - x1) * math.cos(math.radians((y1 + y2) / 2)), y2 - y1)
               for (x1, y1, *_), (x2, y2, *_) in zip(line, line[1:]))


def _metre_scale(feature, j):
    """Rank intact lines by the first zoom at which their bounds span a screen pixel.

    The Chart's Web Mercator world is 256 * 2**zoom pixels. One pixel of extent
    is conservative even for a loop: a long path can fit inside the simplifier's
    0.375 pixel radius. Never change the spacing-assigned zoom or any vertex.
    """
    line = feature['geometry']['coordinates'][j]
    xs, ys = zip(*((point[0], point[1]) for point in line))
    south, north = (math.asinh(math.tan(math.radians(y))) for y in (min(ys), max(ys)))
    span = max(math.radians(max(xs) - min(xs)), north - south) * (256 / math.tau)
    first = max(feature['properties']['minzoom'], math.ceil(-math.log2(span))) if span else math.inf
    return first, span


def _metre_tiles(line):
    """Chart z18 displays 512px tiles at z17 (web/map/engine.ts).

    Vertex locations guide selection only. They cannot establish support
    between vertices or ensure the resulting line survives screen clipping.
    """
    return {(math.floor((x + 180) * (2**17 / 360)),
             math.floor((1 - math.asinh(math.tan(math.radians(y))) / math.pi) * 2**16))
            for x, y, *_ in line}


def _metre_pairs(footprints, selected, cost):
    """Prefer a neighbouring metre depth where the first pass left no pair."""
    by_tile = defaultdict(set)
    for (i, j), (depth, tiles) in footprints.items():
        if j in selected[i]:
            for tile in tiles:
                by_tile[tile].add(depth)
    unpaired = {k: levels for k, levels in by_tile.items() if not any(d + 1 in levels for d in levels)}
    pairs = {}
    for (i, j), (depth, tiles) in footprints.items():
        if j in selected[i]:
            continue
        hits = [k for k in tiles if k in unpaired and (depth - 1 in unpaired[k] or depth + 1 in unpaired[k])]
        if hits:
            pick = (cost(i, j)[0] / len(hits), -len(hits), i, j)
            for tile in hits:
                pairs[tile] = min(pick, pairs.get(tile, pick))
    return sorted(set(pairs.values()))


def _metre_order(features, bands, selected, cost, scales, center):
    """Yield candidates to the exact byte fitter. Only accepted parts enter selected."""
    start, end = dc.METRE_ZOOMS.start, dc.OVERVIEW_MAX_ZOOM
    middle = (start + end) // 2
    order, representatives, axes = [], {}, {}
    shallow, steps, home, near = {}, {}, {}, {}
    footprints, present = {}, set()
    for (detail, cell), parts in bands.items():
        by_zoom = defaultdict(list)
        for i, j in parts:
            feature = features[i]
            first, span = scales[i, j]
            size, _ = cost(i, j)
            line = feature['geometry']['coordinates'][j]
            # 1–10 m is the band with one-metre steps in M_LEVELS. Prefer
            # existing lines, then detail-only parts (free in the overview).
            # Look for shallow water across z18 tiles and distinct depths in
            # each z15 parent. Prefer wider parts there at a similar cost.
            depth = feature['properties']['depth_m']
            if first <= 18 and depth <= 10:
                tiles = _metre_tiles(line)
                footprints[i, j] = depth, tiles
                pick = (j not in selected[i], not detail, size / len(tiles), -span, i, j)
                for tile in tiles:
                    shallow[tile] = min(pick, shallow.get(tile, pick))
                if first <= 15:
                    pick = (j not in selected[i], not detail, size / (len(tiles) * math.sqrt(span)), -span, i, j)
                    for x, y in tiles:
                        key = (x >> 3, y >> 3, depth)
                        steps[key] = min(pick, steps.get(key, pick))
            if not detail and first <= end:
                # Retain a legible representative of each depth when possible.
                key = _line_group(feature)[:3]
                if j in selected[i]:
                    present.add(key)
                for z in (end, middle):
                    if first <= z:
                        pick = (size / math.sqrt(span * 2**z), -span, i, j)
                        representatives[z, key] = min(pick, representatives.get((z, key), pick))
                # A single faraway line for each depth can leave the
                # initial view empty. Check a cell around the map center.
                if center and any(max(abs(x - center[1]), abs(y - center[0])) <= _CELL_DEGREES / 2
                                  for x, y, *_ in line):
                    efficient = (-span / size, size, i, j)
                    home[key] = min(efficient, home.get(key, efficient))
            if j in selected[i]:
                continue
            # A fourfold byte cost needs twice the span to win. A linear
            # penalty would again favour cheap fragments over a long coast.
            value = (-span / math.sqrt(size), size, i, j)
            if first == start:
                for axis in enumerate(cell):
                    axes[axis] = min(value, axes.get(axis, value))
            elif detail and first == end + 1:
                near[cell] = min(value, near.get(cell, value))
            by_zoom[first].append(value)
        # Give each cell a turn before a second line there at the same scale.
        for zoom, values in by_zoom.items():
            for rank, value in enumerate(sorted(values)):
                order.append((detail, zoom, rank, *value))
    ranked = [(i, j) for *_, i, j in sorted(order)]

    def picks(values):
        return [(i, j) for *_, i, j in sorted(values) if j not in selected[i]]

    # Make room for the strongest early line before optional later appearances.
    # On a sparse coast one whole line can occupy most of the overview. Then
    # cover depths, first-zoom rows and columns, and the first detail zoom.
    # Compare costs per shallow tile and per square root of mid-zoom span.
    # A line may satisfy several preferences but must only be charged once.
    coverage = [value[2:] for value in set(shallow.values()) if value[0]]
    coverage.extend(value for (z, _), value in representatives.items() if z == middle)
    depths = picks(value for (z, key), value in representatives.items() if z == end and key not in present)
    second = picks(value for (z, key), value in representatives.items() if z == end and key in present)
    yield from dict.fromkeys(ranked[:1] + depths + picks(axes.values()) + second + picks(home.values())
                             + picks(near.values()) + picks(coverage) + picks(set(steps.values())))
    yield from picks(_metre_pairs(footprints, selected, cost))
    yield from ((i, j) for i, j in ranked if j not in selected[i])


def _compact_arena(full, overview, budgets, sizes, view, center=None, prior=None, deferred=None):
    """Fit whole original lines, spreading the overview across latitude/longitude cells.

    A cell's midpoint is a coverage proxy, not proof of continuous coverage.
    Fail if even one populated overview cell cannot be retained.
    """
    features = list(full['features'])
    visible = {id(feature) for feature in overview['features']}
    pier = view['pier_view']['contours_tier']
    protected, bands, edges = {}, defaultdict(list), []
    overflow = next(_budget_error(name, size, cap) for name, size, cap in zip(_PAIR_NAMES, sizes, budgets)
                    if size > cap)
    for i, feature in enumerate(full['features']):
        p, geometry = feature['properties'], feature['geometry']
        if p.get('kind') == 'survey-edge' and geometry['type'] == 'MultiLineString':
            # The edge draws from the first tier's zoom, so it is in the overview too. San Diego's 58 BlueTopo
            # tiles made one 325,903-byte edge, over the 300 KB overview cap on its own (AGE-757), so its parts
            # are fitted after the overview cells and one line per depth group, longest first; an edge that fits
            # there stays whole.
            edges.append(i)
        elif p.get('kind') == 'survey-edge' and geometry['type'] == 'LineString':
            protected[i] = feature
        elif p.get('kind') != 'contour' or geometry['type'] not in ('LineString', 'MultiLineString'):
            raise receipts.ReceiptError(f'{overflow}; cannot compact protected feature {feature.get("id")}')
        elif (p.get('estimated') is not True or p['tier'] == pier or 'provenance' in p
              or geometry['type'] != 'MultiLineString'):
            protected[i] = feature
        else:
            for j, line in enumerate(geometry['coordinates']):
                bands[(id(feature) not in visible, _coverage_cell(line))].append((i, j))

    floor = _with_features(full, list(protected.values()))
    pair = (floor, dc.overview_contours(floor))
    used = [_json_bytes(item) + 1 for item in pair]
    counts = [len(item['features']) for item in pair]
    for name, size, cap in zip(_PAIR_NAMES, used, budgets):
        if size > cap:
            raise receipts.ReceiptError(f'{overflow}; protected features exceed budget '
                                        f'({name} needs {size} bytes for them)')
    selected = defaultdict(set)
    metre = full['provenance'].get('set') == dc.M_V1

    def group_for(feature):
        key = _line_group(feature)
        # Metre lines stay visible forever. Reserve each source/tier/depth in
        # each form before fitting repeated appearances at later zooms.
        return (*key[:3], id(feature) in visible) if metre else key

    covered = {group_for(feature) for feature in protected.values()
               if feature['properties'].get('kind') == 'contour'}

    def cost(i, j):
        feature = features[i]
        line = feature['geometry']['coordinates'][j]
        if selected[i]:
            return _json_bytes(line) + 1, False
        empty = {**feature, 'geometry': {**feature['geometry'], 'coordinates': []}}
        return _json_bytes(empty) + _json_bytes(line), True

    def additions_for(i, j):
        amount, new = cost(i, j)
        indices = (0, 1) if id(features[i]) in visible else (0,)
        additions = {k: amount + (int(counts[k] > 0) + len(str(counts[k] + 1)) - len(str(counts[k]))
                                  if new else 0) for k in indices}
        return additions, new

    def add(i, j):
        additions, new = additions_for(i, j)
        indices = additions.keys()
        if any(used[k] + additions[k] > budgets[k] for k in indices):
            return False
        for k in indices:
            used[k] += additions[k]
            counts[k] += int(new)
        selected[i].add(j)
        if features[i]['properties'].get('kind') == 'contour':
            covered.add(group_for(features[i]))
        return True

    # First reserve the least expensive visible part in every latitude/longitude cell.
    # Deterministic ties preserve the original input order.
    for key, parts in sorted(bands.items()):
        if key[0]:
            continue
        if not any(add(i, j) for i, j in sorted(parts, key=lambda part: (
                additions_for(*part)[0][0], part))):
            raise receipts.ReceiptError(f'{overflow}; cannot retain overview cell {key[1]}')

    groups = defaultdict(list)
    scales = {}
    for parts in bands.values():
        for i, j in parts:
            groups[group_for(full['features'][i])].append((i, j))
            if metre:
                scales[i, j] = _metre_scale(full['features'][i], j)

    def floor_rank(part):
        size = cost(*part)[0]
        if metre and scales[part][0] <= dc.OVERVIEW_MAX_ZOOM:
            # For a depth's first representative, prefer a part spanning a
            # pixel by the last overview zoom. Weight its byte cost by the
            # number of eligible zooms so a slightly cheaper late part cannot
            # displace a useful earlier one. Keep the cheap fallback.
            z = full['features'][part[0]]['properties']['minzoom']
            return 0, size / math.sqrt(dc.OVERVIEW_MAX_ZOOM + 1 - z), part
        return 1, size, part

    for group, parts in groups.items():
        if group not in covered:
            for i, j in sorted(parts, key=floor_rank):
                if add(i, j):
                    break

    # Then the survey edges, longest parts first (the producer already drops parts under EDGE_MIN_LENGTH_M);
    # a part that no longer fits is left out and counted in the retention metrics.
    for i, j in sorted(((i, j) for i in edges for j in range(len(full['features'][i]['geometry']['coordinates']))),
                       key=lambda part: (-_line_length(full['features'][part[0]]['geometry']['coordinates'][part[1]]),
                                         part)):
        add(i, j)

    def assemble():
        result = protected.copy()
        for i, parts in selected.items():
            if parts:
                feature = features[i]
                geometry = feature['geometry']
                result[i] = {**feature, 'geometry': {**geometry,
                             'coordinates': [geometry['coordinates'][j] for j in sorted(parts)]}}
        return _with_features(full, [result[i] for i in sorted(result)])

    if metre:
        optional = []
        for i, j in _metre_order(features, bands, selected, cost, scales, center):
            if add(i, j) and id(features[i]) not in visible:
                optional.append((i, j))
        if prior is not None:
            # Freeze the entire overview, group reservations, protected data
            # and survey edges. Only reallocate optional full-file bytes.
            for i, j in optional:
                selected[i].remove(j)
            fixed = assemble()
            used[0], counts[0] = _json_bytes(fixed) + 1, len(fixed['features'])
            later = {}
            kept = {(i, j) for i, parts in selected.items() for j in parts}

            def destination(i):
                if id(features[i]) in visible:
                    # The overview could not fit this part. Start it in the
                    # detail file, always later than the 3 px spacing floor.
                    # Copy every vertex, source, depth and datum unchanged.
                    if i not in later:
                        f = features[i]
                        later[i] = len(features)
                        features.append({**f, 'id': f['id'] + '-detail',
                                         'properties': {**f['properties'], 'minzoom': dc.OVERVIEW_MAX_ZOOM + 1}})
                    i = later[i]
                return i

            def amount(i, j):
                return additions_for(destination(i), j)[0][0]

            order = contour_detail.preferred(prior, pier, features, bands, kept, amount, budgets[0] - used[0],
                                              optional, scales=scales)
            for i, j in order:
                if (i, j) not in kept and add(destination(i), j):
                    kept.add((i, j))
            for i, j in optional:
                if j not in selected[i]:
                    add(i, j)
            if deferred is not None:
                deferred.update({features[new]['id']: features[i]['properties']['minzoom']
                                 for i, new in later.items() if selected[new]})
    else:
        # Keep the existing foot-contour order, cheapest across bands in turn.
        queues = [iter(sorted(parts, key=lambda part: (cost(*part)[0], part)))
                  for _, parts in sorted(bands.items())]
        while queues:
            pending = []
            for queue in queues:
                part = next(queue, None)
                if part is not None:
                    i, j = part
                    if j not in selected[i]:
                        add(i, j)
                    pending.append(queue)
            queues = pending
    result = assemble()
    for name, item, cap in zip(_PAIR_NAMES, (result, dc.overview_contours(result)), budgets):
        size = _json_bytes(item) + 1
        if size > cap:
            raise _budget_error(name, size, cap)
    return result


def _edge_lines(document):
    return sum(len(feature['geometry']['coordinates']) for feature in document['features']
               if feature['properties'].get('kind') == 'survey-edge' and feature['geometry']['type'] == 'MultiLineString')


def _retention_metrics(before, after, deferred=None):
    original, retained = _line_counts(before), _line_counts(after, deferred)
    depth = 'depth_m' if before['provenance'].get('set') == dc.M_V1 else 'depth_ft'
    fields = ('source_id', 'tier', depth, 'minzoom', 'maxzoom')
    dropped_edges = _edge_lines(before) - _edge_lines(after)
    return {'original_lines': sum(original.values()), 'retained_lines': sum(retained.values()),
            **({'deferred_lines': sum(len(f['geometry']['coordinates']) for f in after['features']
                                      if f.get('id') in deferred)} if deferred else {}),
            'original_groups': len({key[:3] for key in original}),
            'retained_groups': len({key[:3] for key in retained}),
            'dropped_lines_by_group': [dict(zip(fields, key), dropped=count - retained[key])
                                       for key, count in original.items() if count != retained[key]],
            **({'dropped_survey_edge_lines': dropped_edges} if dropped_edges else {})}


def _stamp_bytes(collection):
    """Bytes the preview assembler and platform publish add after this stage: review_expires (an ISO
    date) and review_days (scripts/relief/central_preview_assets.py, depth_contours.publish_depth_contours)."""
    provenance = collection['provenance']
    stamped = {**provenance, 'review_expires': '0000-00-00', 'review_days': dc.SOURCE_REVIEW_DAYS}
    return _json_bytes(stamped) - _json_bytes(provenance)


def _selected_pair(collection, region, view, *, prior=None):
    """The serializer boundary shared by the stage and the read-only replay."""
    overview = dc.overview_contours(collection)
    budgets = dc.size_budgets(collection)
    metre = collection['provenance'].get('set') == dc.M_V1
    if metre or region.get('id') in COVERAGE_FIT_REGIONS:
        # Fit below each cap by the later review stamp, so the stamped pair still fits (Point Arena's
        # overview fitted to 299,987 bytes was refused at 300,035). Served regions keep their reviewed bytes.
        budgets = tuple(cap - _stamp_bytes(collection) for cap in budgets)
    metrics = {}
    if view is not None and (metre or (region.get('id') in WHOLE_LINE_BUDGET_REGIONS
                                       and collection['provenance'].get('set') == dc.FT_V3)):
        original = (collection, overview)
        sizes = tuple(_json_bytes(document) + 1 for document in original)
        compacted = any(size > cap for size, cap in zip(sizes, budgets))
        deferred = {}
        if compacted:
            if metre or region.get('id') in COVERAGE_FIT_REGIONS:
                center = region.get('map', {}).get('center') if metre else None
                collection = _compact_arena(collection, overview, budgets, sizes, view, center, prior, deferred)
            else:
                collection = _compact_morro(collection, overview, budgets, sizes, view,
                                            drop_groups=region.get('id') != 'morro-bay')
            overview = dc.overview_contours(collection)
        metrics['compacted'] = compacted
        for name, before, after in zip(('full', 'overview'), original, (collection, overview)):
            metrics[name] = _retention_metrics(before, after, deferred if name == 'full' else None)
    return collection, overview, budgets, metrics


def build(ctx, out):
    _, region, sources, entries, *_ = ctx.contour_job
    if not entries:
        raise receipts.Held('no selected source is cleared and bound for public contours')
    try:
        if ctx.contour_view is None:
            collection, metrics = trace(ctx.contour_job)
        else:
            collection = (trace_v3(ctx.contour_job, ctx.contour_view, metre=True)
                          if getattr(ctx, 'contour_metre', False) else trace_v3(ctx.contour_job, ctx.contour_view))
            metrics = {'style': ctx.contour_style}
    except SystemExit as exc:
        raise receipts.ReceiptError(str(exc)) from None
    collection, overview, budgets, size_metrics = _selected_pair(
        collection, region, ctx.contour_view, prior=getattr(ctx, 'contour_prior', None))
    metrics.update(size_metrics)
    selected = {row['source_id'] for row, *_ in entries}
    for filename, value, budget in zip(_PAIR_NAMES, (collection, overview), budgets):
        dc.check_selected_contours(value, region, sources, selected, view=ctx.contour_view)
        size = atomic_json(out / filename, value)['bytes']
        if size > budget:
            raise _budget_error(filename, size, budget)
    return metrics
