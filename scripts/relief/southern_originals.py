#!/usr/bin/env python3
"""Screen the six southern BlueTopo census sets. Prints one local receipt or refuses.

Inputs are local, already-held data. Redirect successful stdout to a scratch
file; receipts contain original paths and must not be committed or published.
"""
import argparse
import hashlib
import json
from pathlib import Path
import sys
from collections import defaultdict

import pyproj
import rasterio


FAMILY = 'nbs_bluetopo'
REGIONS = ('santa-barbara-channel', 'channel-islands-north', 'santa-monica-palos-verdes',
           'san-pedro-orange-county', 'san-diego', 'outer-islands-borderland')


def pinned(path, expected):
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != expected:
        raise ValueError(f'{path}: input pin mismatch')
    return raw


def whole_metre(t):
    return all(float(v).is_integer() for v in (t.a, t.c, t.f))


def header(path):
    with rasterio.open(path) as ds:
        crs = pyproj.CRS.from_wkt(ds.crs.to_wkt())
        epsg = [part.to_epsg() for part in crs.sub_crs_list]
        t = ds.transform
        if (len(epsg) != 2 or epsg[0] not in (26910, 26911) or epsg[1] != 5703
                or [a.direction for a in crs.axis_info] != ['east', 'north', 'up']
                or not all(a.unit_conversion_factor == 1 for a in crs.axis_info)
                or ds.driver != 'GTiff' or ds.descriptions[0] != 'Elevation'
                or ds.units[0] != 'm' or ds.dtypes[0] != 'float32'
                or ds.scales[0] != 1 or ds.offsets[0] != 0
                or ds.nodata is None or ds.nodata == ds.nodata
                or [a.name for a in ds.mask_flag_enums[0]] != ['nodata']
                or t.a not in (2, 4, 16) or t.e != -t.a or t.b or t.d or not whole_metre(t)):
            raise ValueError(f'{path}: invalid header')
        return dict(epsg=epsg, transform=list(t)[:6], res=t.a, shape=list(ds.shape))


def verify_tile(path, root, inventory, catalog):
    if (not path.is_absolute() or not path.is_relative_to(root / FAMILY)
            or path.resolve() != path or not path.is_file()):
        raise ValueError(f'{path}: wrong path or not held')
    rows = inventory.get(str(path), [])
    matches = catalog.get(path.relative_to(root).as_posix(), [])
    if not rows or len(matches) != 1:
        raise ValueError(f'{path}: unmatched or ambiguous receipt')
    source, = matches
    if source.get('family') != FAMILY or any(
        r.get('family') != FAMILY or r.get('status') != 'ok' or r.get('kind') != 'elevation'
        or r.get('admissible_now') is not True or r.get('hold_reason') for r in rows
    ):
        raise ValueError(f'{path}: inventory hold or wrong source family')
    expected, size = source.get('sha256'), source.get('size')
    for row in rows:
        if row.get('sha256_receipt') != expected:
            raise ValueError(f"{path}: inventory digest {row.get('sha256_receipt')} != catalog digest {expected}")
        if row.get('size') != size:
            raise ValueError(f'{path}: inventory and catalog sizes differ')
    before = path.stat()
    if before.st_size != size:
        raise ValueError(f'{path}: catalog and original sizes differ')
    with path.open('rb') as stream:
        actual = hashlib.file_digest(stream, 'sha256').hexdigest()
    if actual != expected:
        raise ValueError(f'{path}: file digest {actual} != receipt digest {expected}')
    metadata = header(path)
    after = path.stat()
    attrs = ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
    if path.resolve() != path or any(getattr(before, a) != getattr(after, a) for a in attrs):
        raise ValueError(f'{path}: original changed during screening')
    return dict(path=str(path), sha256=actual, bytes=before.st_size, **metadata)


def index(raw, key):
    result = defaultdict(list)
    for line in raw.splitlines():
        if line.strip():
            row = json.loads(line)
            result[row.get(key)].append(row)
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('region', choices=REGIONS)
    parser.add_argument('--seafloor-root', type=Path, required=True)
    parser.add_argument('--census', type=Path, required=True)
    parser.add_argument('--inventory', type=Path, required=True)
    for key in ('census', 'inventory', 'catalog'):
        parser.add_argument(f'--{key}-sha256', required=True)
    args = parser.parse_args(argv)
    try:
        root = args.seafloor_root.resolve(strict=True)
        census = json.loads(pinned(args.census, args.census_sha256))
        summary = census.get('summary') if isinstance(census, dict) else None
        census_region = summary.get('region') if isinstance(summary, dict) else None
        if census_region != args.region:
            raise ValueError(f'census summary.region {census_region!r} != requested region {args.region!r}')
        inventory = index(pinned(args.inventory, args.inventory_sha256), 'path')
        catalog = index(pinned(root / '_geofetch/catalog.jsonl', args.catalog_sha256), 'dest')
        paths = [Path(row['path']) for row in census['files'] if row.get('family') == FAMILY]
        if not paths or len(paths) != len(set(paths)):
            raise ValueError('census must contain nonempty, unique BlueTopo paths')
        with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN='EMPTY_DIR'):
            sources = [verify_tile(p, root, inventory, catalog) for p in sorted(paths)]
    except (OSError, ValueError, KeyError, TypeError, IndexError, pyproj.exceptions.CRSError) as exc:
        print(f'REFUSED: {exc}', file=sys.stderr)
        return 1
    print(json.dumps(dict(schema=f'lane-E/{args.region}-source-set/v1', region=args.region,
                          source='noaa-bluetopo', decision='Screen pinned v1 census membership only; no halo additions or release approval',
                          status='original-bytes-matched; not a coarse binding',
                          census_sha256=args.census_sha256, inventory_sha256=args.inventory_sha256,
                          catalog_sha256=args.catalog_sha256, source_rows=len(paths),
                          unique_tiles=len(sources), distinct_bytes=sum(r['bytes'] for r in sources),
                          invalid_headers=0, held=0, unmatched=0, candidate_sources=sources,
                          unchecked=['coarse output and reproducibility', 'water and NORM bindings', 'sole verifier decision']),
                     indent=2, sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main())
