"""Build SkipperCast forecast tiles from NOAA and ECMWF GRIB data.

    PYTHONPATH=src python -m skippercast.forecast.build --output var/forecasts \
        [--previous var/forecasts-published] [--models gfs_global,ecmwf_wam] [--force] \
        [--run-manifest var/runs/forecast-build.json]

For each model: find the newest complete cycle; if it is already published,
reuse the previous tiles; otherwise download the needed fields for every
forecast hour, cut the California box, and write 1-degree tiles plus a
manifest. A model that fails reports the issue and retains only verified tiles.
"""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import re
import shutil
import sys
import time


def log_err(message):
    print(message, file=sys.stderr, flush=True)

import numpy as np

from .fetch import download_all, latest_cycle, plan_step
from .models import BOX, MODELS
from ..util.time import stamp as util_stamp

SCHEMA = 1
MISSING = -32768


def stamp(moment=None):
    return util_stamp(moment, to_utc=False)


# ---- decoding ------------------------------------------------------------------

def decode(message):
    """GRIB2 message bytes -> (values[lat_ascending, lon_ascending], lats, lons)."""
    import eccodes
    handle = eccodes.codes_new_from_message(message)
    try:
        grid_type = eccodes.codes_get(handle, 'gridType')
        if grid_type not in ('regular_ll', 'regular_gg'):
            raise ValueError(f'Unsupported grid type {grid_type}')
        ni, nj = eccodes.codes_get(handle, 'Ni'), eccodes.codes_get(handle, 'Nj')
        lat1 = eccodes.codes_get(handle, 'latitudeOfFirstGridPointInDegrees')
        lat2 = eccodes.codes_get(handle, 'latitudeOfLastGridPointInDegrees')
        lon1 = eccodes.codes_get(handle, 'longitudeOfFirstGridPointInDegrees')
        lon2 = eccodes.codes_get(handle, 'longitudeOfLastGridPointInDegrees')
        negative_i = eccodes.codes_get(handle, 'iScansNegatively')
        missing = eccodes.codes_get(handle, 'missingValue')
        values = eccodes.codes_get_values(handle).astype(np.float64)
        if eccodes.codes_get(handle, 'bitmapPresent'):
            values[values == missing] = np.nan
    finally:
        eccodes.codes_release(handle)
    grid = values.reshape(nj, ni)
    if grid_type == 'regular_gg':  # Gaussian latitudes are nearly, not exactly, uniform
        handle = eccodes.codes_new_from_message(message)
        try:
            lats = np.array(eccodes.codes_get_array(handle, 'distinctLatitudes'), dtype=float)
        finally:
            eccodes.codes_release(handle)
        if (lats[0] > lats[-1]) != (lat1 > lat2):
            lats = lats[::-1]
    else:
        lats = np.linspace(lat1, lat2, nj)
    if lats[0] > lats[-1]:
        grid, lats = grid[::-1], lats[::-1]
    direction = -1 if negative_i else 1
    span = (direction * (lon2 - lon1)) % 360 or 360
    step = span / (ni - 1) if span != 360 else 360 / ni
    lons = (lon1 + direction * step * np.arange(ni) + 180) % 360 - 180
    if negative_i:
        grid, lons = grid[:, ::-1], lons[::-1]
    return grid, lats, lons


def subset(grid, lats, lons, box=BOX):
    """Cut the box plus one cell of margin; longitudes must be contiguous there."""
    dlat, dlon = abs(lats[1] - lats[0]), abs(float(np.diff(lons[:2])[0]) % 360)
    rows = np.where((lats >= box['south'] - 1.01 * dlat) & (lats <= box['north'] + 1.01 * dlat))[0]
    cols = np.where((lons >= box['west'] - 1.01 * dlon) & (lons <= box['east'] + 1.01 * dlon))[0]
    if rows.size == 0 or cols.size == 0:
        raise ValueError('Model grid does not cover the California box')
    order = cols[np.argsort(lons[cols])]
    if np.any(np.diff(lons[order]) <= 0) or np.any(np.abs(np.diff(lons[order]) - dlon) > 1e-6):
        raise ValueError('Longitudes are not contiguous across the box')
    return grid[np.ix_(rows, order)], lats[rows], lons[order]


def regrid(grid, lats, lons, target_lats, target_lons, nearest=False):
    """Bilinear (or nearest) resampling between ascending lat/lon grids."""
    if nearest:
        rows = np.clip(np.searchsorted(lats, target_lats), 1, len(lats) - 1)
        rows -= (target_lats - lats[rows - 1]) < (lats[rows] - target_lats)
        cols = np.clip(np.searchsorted(lons, target_lons), 1, len(lons) - 1)
        cols -= (target_lons - lons[cols - 1]) < (lons[cols] - target_lons)
        return grid[np.ix_(rows, cols)]
    along = np.stack([np.interp(target_lons, lons, row) for row in grid])
    return np.stack([np.interp(target_lats, lats, along[:, i]) for i in range(along.shape[1])], axis=1)


DIRECTION_FIELDS = ('wave_direction', 'wind_wave_direction', 'swell_wave_direction', 'secondary_swell_wave_direction')


def regrid_direction(grid, lats, lons, target_lats, target_lons):
    """Bilinear resampling of compass bearings in degrees (FROM convention), so 359 and 1 meet at north.

    Sine and cosine of each valid bearing are resampled with `regrid`; the bearing is recovered with atan2.
    Non-finite or outside-0..360 source values are missing, and so is any result whose components are
    missing or cancel (opposite bearings), never a bearing invented from the remaining neighbours.
    """
    grid = np.asarray(grid, dtype=float)
    valid = np.isfinite(grid) & (grid >= 0) & (grid <= 360)
    radians = np.radians(np.where(valid, grid, np.nan))
    sin = regrid(np.sin(radians), lats, lons, target_lats, target_lons)
    cos = regrid(np.cos(radians), lats, lons, target_lats, target_lons)
    usable = np.isfinite(sin) & np.isfinite(cos)
    sin, cos = np.where(usable, sin, 0.0), np.where(usable, cos, 0.0)
    usable &= np.hypot(sin, cos) > 1e-12
    bearing = np.round(np.degrees(np.arctan2(sin, cos)), 9) % 360  # rounding keeps float dust at north from reading 359.99999…
    bearing = np.where(bearing >= 360, 0.0, bearing)
    return np.where(usable, bearing, np.nan)


# ---- per-model build -----------------------------------------------------------

def convert(model, name, cube, times):
    how = model.field(name).convert
    if how == 'kelvin':
        return cube - 273.15
    if how == 'rate_per_hour':          # kg m-2 s-1 == mm/s
        return cube * 3600.0
    if how == 'fraction':
        return cube * 100.0
    if how == 'accumulated_m':          # total since initialization -> mean mm/h over the preceding interval
        # A cell stays missing (NaN) unless the accumulations it depends on are finite: a missing or nonfinite
        # initial value is not "no rain yet", and an interval needs both of its endpoints.
        finite = np.isfinite(cube)
        rate = np.full_like(cube, np.nan)
        rate[0] = np.where(finite[0], 0.0, np.nan)
        for t in range(1, len(times)):
            hours = (times[t] - times[t - 1]) / 3600
            step = np.full(cube[t].shape, np.nan)
            np.subtract(cube[t], cube[t - 1], out=step, where=finite[t] & finite[t - 1])
            rate[t] = np.maximum(step, 0) * 1000.0 / hours
        return rate
    return cube


# Physical range of each field in canonical (post-convert) units, inclusive; a decoded value outside it
# (e.g. a missing-value sentinel in a GRIB without a bitmap) is stored as missing. Unlisted fields are unbounded.
RANGES = {'u10': (-100, 100), 'v10': (-100, 100), 'gust': (0, 150), 'visibility': (0, 100000),
          't2m': (-90, 60), 'precipitation': (0, 500), 'cloud_cover': (0, 100), 'wave_peak_period': (0, 40)}
RANGES.update({f'{kind}_{part}': limits for kind in ('wave', 'wind_wave', 'swell_wave', 'secondary_swell_wave')
               for part, limits in (('height', (0, 30)), ('period', (0, 40)), ('direction', (0, 360)))})
RAW_ACCUMULATED_M = (0, 10)  # bound on each raw accumulated step, before differencing


def outside(cube, limits):
    return np.isfinite(cube) & ((cube < limits[0]) | (cube > limits[1]))


def bound(model, name, cube, log, dropped=0):
    """Finite values outside the field's range -> NaN; logs how many (plus `dropped` set missing before convert)."""
    out = outside(cube, RANGES.get(name, (-np.inf, np.inf)))
    if count := int(out.sum()) + dropped:
        log(f'{model.id} {name}: {count} values out of range set missing')
    return np.where(out, np.nan, cube)


def fetch_model(model, cycle, workers=16, log=log_err):
    """Download and decode every step -> (times, lats, lons, {field: cube}, sea mask)."""
    want = [(f.name, f.select) for f in model.fields]
    mask_key = '__mask__'

    def step_job(step):
        wanted = want + ([(mask_key, model.mask)] if model.mask and step == model.steps[0] else [])
        plan = plan_step(model, cycle, step, wanted)
        blobs = download_all([(name, url, rng) for name, url, rng in plan], workers=4)
        return step, {name: subset(*decode(blob)) for name, blob in blobs.items()}

    started = time.time()
    if model.family == 'ecmwf':
        workers = min(workers, 8)  # ECMWF's portal, the second host, limits connections
    with ThreadPoolExecutor(max_workers=max(1, workers // 4)) as pool:
        results = dict(pool.map(step_job, model.steps))
    log(f'{model.id}: {len(results)} steps downloaded and decoded in {time.time() - started:.0f}s')
    for f in model.fields:  # a field the index offers at no step fails the model, never publishes all-missing
        have = [s for s in model.steps if f.name in results[s]]
        if not have:
            raise ValueError(f'{model.id} {f.name}: not offered at any step (index selector {f.select})')
        if len(have) < len(model.steps):
            log(f'{model.id} {f.name}: missing at {len(model.steps) - len(have)} of {len(model.steps)} steps')
    native = [f.name for f in model.fields if len(f.select) > 2 and f.select[2] == 'native']
    ref = native[0] if native else model.fields[0].name
    # the loop above raised for a field offered at no step, so next() always finds one
    ref_step = next(s for s in model.steps if ref in results[s])
    reference = results[ref_step][ref]
    if ref_step != model.steps[0]:
        log(f'{model.id} {ref}: reference grid from step {ref_step}')
    _, lats, lons = reference
    shape = reference[0].shape
    for step_fields in results.values():  # put every field on the reference grid
        for name, (grid, glats, glons) in list(step_fields.items()):
            if grid.shape != shape or not np.allclose(glats, lats) or not np.allclose(glons, lons):
                if name in DIRECTION_FIELDS:
                    resampled = regrid_direction(grid, glats, glons, lats, lons)
                else:
                    resampled = regrid(grid, glats, glons, lats, lons, nearest=name == mask_key)
                step_fields[name] = (resampled, lats, lons)
    times = [int(cycle.timestamp()) + 3600 * step for step in model.steps]
    cubes = {}
    for f in model.fields:
        cube = np.full((len(model.steps), *shape), np.nan)
        for t, step in enumerate(model.steps):
            got = results[step].get(f.name)
            if got is not None:
                if got[0].shape != shape or not np.allclose(got[1], lats) or not np.allclose(got[2], lons):
                    raise ValueError(f'{model.id} {f.name} grid changed at step {step}')
                cube[t] = got[0]
        raw = outside(cube, RAW_ACCUMULATED_M) if f.convert == 'accumulated_m' else np.zeros(cube.shape, bool)
        cube[raw] = np.nan  # a raw sentinel must not poison the neighbouring differences
        cubes[f.name] = bound(model, f.name, convert(model, f.name, cube, times), log, int(raw.sum()))
    if model.mask:
        mask_grid = results[model.steps[0]].get(mask_key)
        if mask_grid is None:
            raise ValueError(f'{model.id} land-sea mask missing')
        fractions = mask_grid[0]
        valid = np.isfinite(fractions) & (fractions >= 0.0) & (fractions <= 1.0)
        if not valid.any():
            raise ValueError(f'{model.id} land-sea mask has no valid fractions')
        sea = valid & (fractions < 0.5)
    else:
        first_field = model.fields[0].name
        sea = np.isfinite(cubes[first_field]).any(axis=0)
    return times, lats, lons, cubes, sea


def quantize(values, scale):
    # int16 holds +/-32767 steps; -32768 is MISSING. A value needing more steps was never representable, so it is
    # stored as missing rather than clamped to the end of the range (400 mm/h must not read as 327.67).
    q = np.round(values / scale)
    q = np.where(np.isfinite(q) & (np.abs(q) <= 32767), q, MISSING).astype('<i2')
    return base64.b64encode(q.tobytes()).decode()


def tile_keys(box=BOX):
    return [(lat, lon) for lat in range(box['south'], box['north']) for lon in range(box['west'], box['east'])]


def write_tiles(model, cycle, times, lats, lons, cubes, sea, out_dir):
    """Write 1-degree tiles containing at least one sea cell; return their keys."""
    dlat, dlon = float((lats[-1] - lats[0]) / (len(lats) - 1)), float((lons[-1] - lons[0]) / (len(lons) - 1))
    tiles_dir = out_dir / 'tiles'
    tiles_dir.mkdir(parents=True, exist_ok=True)
    keys = []
    for lat0, lon0 in tile_keys():
        core_rows = np.where((lats >= lat0) & (lats < lat0 + 1))[0]
        core_cols = np.where((lons >= lon0) & (lons < lon0 + 1))[0]
        if core_rows.size == 0 or core_cols.size == 0 or not sea[np.ix_(core_rows, core_cols)].any():
            continue
        rows = np.where((lats >= lat0 - 1.01 * dlat) & (lats <= lat0 + 1 + 1.01 * dlat))[0]
        cols = np.where((lons >= lon0 - 1.01 * dlon) & (lons <= lon0 + 1 + 1.01 * dlon))[0]
        key = f'{lat0}_{lon0}'
        tile = {
            'schema_version': SCHEMA, 'model': model.id, 'cycle': int(cycle.timestamp()), 'key': key,
            'times': times, 'lat0': round(float(lats[rows[0]]), 6), 'lon0': round(float(lons[cols[0]]), 6),
            'dlat': round(dlat, 8), 'dlon': round(dlon, 8), 'nlat': int(rows.size), 'nlon': int(cols.size),
            'sea': base64.b64encode(np.packbits(sea[np.ix_(rows, cols)].ravel().astype(np.uint8)).tobytes()).decode(),
            'fields': {name: {'scale': model.field(name).scale, 'data': quantize(cube[:, rows][:, :, cols], model.field(name).scale)}
                       for name, cube in cubes.items()},
        }
        (tiles_dir / f'{key}.json').write_text(json.dumps(tile, separators=(',', ':')))
        keys.append(key)
    return keys


def manifest_for(model, cycle, times, keys, lats, lons, built_at, seconds):
    return {
        'schema_version': SCHEMA, 'model': model.id, 'name': model.name, 'provider': model.provider, 'kind': model.kind,
        'cycle': int(cycle.timestamp()), 'cycle_iso': stamp(cycle), 'built_at': stamp(built_at), 'build_seconds': round(seconds),
        'times': times, 'fields': [f.name for f in model.fields], 'tiles': sorted(keys),
        'grid': {'dlat': round(float(lats[1] - lats[0]), 8), 'dlon': round(float(lons[1] - lons[0]), 8),
                 'resolution_km': model.resolution_km},
        'documentation': model.documentation, 'notes': model.notes,
        # Mirrors Open-Meteo's /static/meta.json so existing freshness checks keep working.
        'meta': {'last_run_initialisation_time': int(cycle.timestamp()),
                 'last_run_modification_time': int(built_at.timestamp()),
                 'last_run_availability_time': int(built_at.timestamp()),
                 'data_end_time': times[-1], 'temporal_resolution_seconds': 3600,
                 'update_interval_seconds': 86400 // len(model.cycles)},
    }


def _verified_previous(model_dir, model_id):
    """Return the manifest only when every listed tile belongs to that generation."""

    try:
        path = model_dir / 'manifest.json'
        if not path.is_file():
            return None
        manifest = json.loads(path.read_text(encoding='utf-8'))
        if (not isinstance(manifest, dict) or manifest.get('model') != model_id
                or manifest.get('schema_version') != SCHEMA):
            return None
        cycle = manifest.get('cycle')
        if type(cycle) is not int:
            return None
        if manifest.get('cycle_iso') != stamp(datetime.fromtimestamp(cycle, timezone.utc)):
            return None
        if not isinstance(manifest.get('built_at'), str) or not manifest['built_at']:
            return None
        keys = manifest.get('tiles')
        if not isinstance(keys, list) or not keys:
            return None
        if any(not isinstance(key, str) or not re.fullmatch(r'-?[0-9]+_-?[0-9]+', key) for key in keys):
            return None
        if len(set(keys)) != len(keys):
            return None
        for key in keys:
            path = model_dir / 'tiles' / f'{key}.json'
            if not path.is_file():
                return None
            tile = json.loads(path.read_text(encoding='utf-8'))
            if (not isinstance(tile, dict) or tile.get('schema_version') != SCHEMA
                    or tile.get('model') != model_id or tile.get('key') != key
                    or type(tile.get('cycle')) is not int or tile['cycle'] != cycle):
                return None
    except (OSError, ValueError, OverflowError):
        return None
    return manifest


def build_one(model, output, previous, force, log):
    target = output / model.id
    cycle = latest_cycle(model)
    if cycle is None:
        raise RuntimeError('no complete cycle published in the last 48 hours')
    source = previous / model.id if previous is not None else None
    prior = _verified_previous(source, model.id) if source is not None else None
    if prior is not None and prior['cycle'] <= time.time():
        found = int(cycle.timestamp())
        # Never replace a newer published run, forced or not: while one host is down, the other may lack the newest run.
        # An older run is no confirmation either: build() keeps the tiles and the time their provider last answered.
        if found < prior['cycle']:
            raise RuntimeError(f"provider lists only the older run {stamp(cycle)}; keeping {prior['cycle_iso']}")
        if found == prior['cycle'] and not force:
            _copy_previous(source, target)
            log(f"{model.id}: {prior['cycle_iso']} already built; reusing")
            return prior, 'current'
    started = time.time()
    times, lats, lons, cubes, sea = fetch_model(model, cycle, log=log)
    staging = output / f'.{model.id}.staging'
    shutil.rmtree(staging, ignore_errors=True)
    keys = write_tiles(model, cycle, times, lats, lons, cubes, sea, staging)
    if not keys:
        raise RuntimeError('no sea tiles produced')
    manifest = manifest_for(model, cycle, times, keys, lats, lons, datetime.now(timezone.utc), time.time() - started)
    (staging / 'manifest.json').write_text(json.dumps(manifest, indent=1))
    shutil.rmtree(target, ignore_errors=True)
    staging.rename(target)
    log(f'{model.id}: built {stamp(cycle)} into {len(keys)} tiles in {time.time() - started:.0f}s')
    return manifest, 'built'


def _copy_previous(source, target):
    if target.resolve() != source.resolve():
        shutil.rmtree(target, ignore_errors=True)
        shutil.copytree(source, target)


def last_answers(previous):
    """Rows with a provider clock from the previous build's index."""
    try:
        models = json.loads((previous / 'index.json').read_text(encoding='utf-8'))['models']
        return {model: row for model, row in models.items() if isinstance(row.get('input_at'), str)}
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return {}


def build(output, previous=None, models=None, force=False, log=log_err, run=None):
    """Build every model; `run` (a skippercast.runs.RunManifest) receives one source row per model.

    `input_at` in the index is when the provider was last asked and answered: the time before it was asked now, for a new run
    and for one confirmed as the newest, and the old time for tiles that were only kept. Tiles from before this rule get the
    start of their run, the only time that is certainly not too late. The trip checks stop using a model three hours after it.
    """
    output.mkdir(parents=True, exist_ok=True)
    status, answers = {}, last_answers(previous) if previous is not None else {}
    for model_id in models or MODELS:
        model = MODELS[model_id]
        started, asked = time.monotonic(), stamp()
        try:
            manifest, state = build_one(model, output, previous, force, log)
            status[model_id] = {'status': 'ok', 'state': state, 'cycle': manifest['cycle_iso'],
                                'built_at': manifest['built_at'], 'tiles': len(manifest['tiles']), 'input_at': asked}
        except Exception as error:  # keep a verified previous generation; report the failed attempt
            log(f'{model_id}: FAILED: {error}')
            kept = False
            source = previous / model_id if previous is not None else None
            saved = _verified_previous(source, model_id) if source is not None else None
            if saved is not None:
                _copy_previous(source, output / model_id)
                kept = True
            else:
                target = output / model_id
                if target.exists():
                    shutil.rmtree(target)
            status[model_id] = {'status': 'failed', 'issue': str(error)[:300], 'kept_previous': kept}
            if saved is not None:
                prior = answers.get(model_id, {})
                cycle, built = saved['cycle_iso'], saved['built_at']
                input_at = prior['input_at'] if prior.get('cycle') == cycle and prior.get('built_at') == built else cycle
                status[model_id].update(cycle=cycle, built_at=built, input_at=input_at)
            if run is not None:
                run.source(model_id, 'failed', error_class=type(error).__name__, kept_previous=kept,
                           duration_ms=round((time.monotonic() - started) * 1000), detail=str(error))
        else:
            if run is not None:
                run.source(model_id, 'ok', state=state, cycle=manifest['cycle_iso'], tiles=len(manifest['tiles']),
                           duration_ms=round((time.monotonic() - started) * 1000),
                           detail=f"{state} {manifest['cycle_iso']}, {len(manifest['tiles'])} tiles")
    index = {'schema_version': SCHEMA, 'generated_at': stamp(), 'box': BOX, 'models': status}
    (output / 'index.json').write_text(json.dumps(index, indent=1))
    return index


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--previous', type=Path)
    parser.add_argument('--models', help='comma-separated subset of: ' + ','.join(MODELS))
    parser.add_argument('--force', action='store_true', help='rebuild even if the cycle is already published')
    parser.add_argument('--run-manifest', type=Path,
                        help='also write a run manifest (skippercast.runs) here; render it with python -m skippercast.report')
    args = parser.parse_args(argv)
    # Progress goes to stderr as structured log records; stdout stays the index JSON
    # that scripts/publish_forecasts.sh captures.
    from ..log import configure
    from ..runs import RunManifest
    logger = configure(job='forecast-build')
    run = RunManifest.start('forecast-build')
    selected = args.models.split(',') if args.models else list(MODELS)
    if args.previous:
        for model_id in selected:
            run.add_input(args.previous / model_id / 'manifest.json', optional=True)
    code = 0
    try:
        index = build(args.output, args.previous, selected, args.force, log=logger.info, run=run)
        print(json.dumps(index, indent=1))
        if all(m['status'] == 'failed' and not m.get('kept_previous') for m in index['models'].values()):
            logger.error('every model failed and none kept a previous generation')
            code = 1
        run.add_output(args.output / 'index.json')
        for model_id, row in index['models'].items():
            if row['status'] == 'ok' or row.get('kept_previous'):
                run.add_output(args.output / model_id / 'manifest.json')
        run.finish(code)
    except Exception as error:
        run.finish(1, error=error)
        raise
    finally:
        if args.run_manifest:
            run.write(args.run_manifest)
            logger.info('run manifest written', extra={'duration_ms': run.duration_ms})
    if code:
        sys.exit(code)


if __name__ == '__main__':
    main()
