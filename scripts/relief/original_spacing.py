#!/usr/bin/env python3
"""Find, and optionally pin, selected originals whose ft-v3 contours would be withheld.

ft-v3 contours draw a tile only when ``catalog/sources.json`` gives its original raster a reviewed
grid spacing (``contours.reviewed_spacing``). A source reviewed per original
(``native_resolution_m_by_original_sha256``, e.g. ``noaa-bluetopo``) needs one pin per original the
region selects; an unpinned original builds without error and silently draws no contours.

    original_spacing.py --region R --out OUT            # check: exit 0 all pinned, 4 some unpinned
    original_spacing.py --region R --out OUT --write --audit FILE

``--write`` rehashes each unpinned original (path from ``select/selection.json``), opens it, requires
a projected CRS with square pixels (and the sidecar's ``source_transform`` when it records one), and
pins that pixel spacing into the source's map in ``catalog/sources.json`` (keys sorted, file
formatting kept). The spacing is the original product's grid spacing, not a survey-resolution or
navigation claim. Then rebuild ``dist/data/source-catalog.json``
(``PYTHONPATH=src python -m skippercast.platform.build``), refresh the catalog hash pins in
``tests/unit/test_coast_recipe.py`` and ``tests/unit/test_sc_recipe_delta.py``, and open a data PR.
Sources with no per-original map (a scalar or no review) are listed as notes, never pinned here.
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPACING_MAP = 'native_resolution_m_by_original_sha256'
EXIT_UNPINNED = 4  # run_region's 'held'


def _reviewed_spacing():
    if str(ROOT / 'src') not in sys.path:
        sys.path.insert(0, str(ROOT / 'src'))
    from skippercast.relief.contours import reviewed_spacing
    return reviewed_spacing


def _sha256(path):
    with open(path, 'rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def _local(table, value):
    path = Path(value)
    return path if path.is_absolute() else table.parent / path


def _metre_eligible(tool, table, row, original, source):
    """The m-v1 producer's own acceptance (contours._trace_v3_grid) of an unpinned direct 1 m CoNED original."""
    if not (row['source_id'] in tool.CONED_NATIVE and row.get('support_path') is None
            and row.get('resolution_m') == 1 and row.get('priority_class') == 'compiled'
            and original not in source.get(SPACING_MAP, {})):
        return False
    try:
        with tool.open_geotiff(_local(table, row['path']), normalized=True) as grid:
            return tool.v3_lattice(grid)[1] == 1
    except (OSError, ValueError):
        return False


def withheld(out, region, catalog_path, *, metre=False):
    """Selected rows whose contours would be withheld: (per-original rows, notes for other sources).

    Returns None when the region has no select table yet (nothing selected, nothing to check).
    metre=True is the m-v1 set: it also accepts an unpinned direct 1 m CoNED original whose lattice is 1 m."""
    table = Path(out) / region / 'select' / 'sources.json'
    if not table.is_file():
        return None
    rows = json.loads(table.read_text(encoding='utf-8'))['sources']
    registry = {row['id']: row for row in json.loads(Path(catalog_path).read_text(encoding='utf-8'))['sources']}
    reviewed_spacing = _reviewed_spacing()
    missing, notes = [], {}
    tool = None
    for row in rows:
        source = registry.get(row['source_id'])
        if source is None or row.get('rights_class') != 'public':
            continue  # contours refuse these rows for their own reasons
        sidecar = None
        original = row.get('original_sha256') or row['sha256']
        if row.get('support_path') is not None:
            sidecar = _local(table, row['path']).with_name('sidecar.json')
            original = json.loads(sidecar.read_text(encoding='utf-8'))['original_sha256']
        if reviewed_spacing(source, original) is not None:
            continue
        if metre:
            if tool is None:
                from skippercast.relief.contours import producer
                tool = producer(ROOT / 'scripts' / 'build_depth_contours.py')
            if _metre_eligible(tool, table, row, original, source):
                continue
        if SPACING_MAP in source and 'native_resolution_m' not in source:
            missing.append({'source_id': row['source_id'], 'selection_id': row['id'], 'original_sha256': original,
                            'grid': str(_local(table, row['path'])),
                            'sidecar': str(sidecar) if sidecar is not None else None})
        else:
            notes[row['source_id']] = notes.get(row['source_id'], 0) + 1
    return missing, notes


def pin_command(python, script, region, out):
    """The runnable pin command (the script is not executable: name the interpreter)."""
    return f'{python} {script} --region {region} --out {out} --write --audit FILE'


def summary(region, result):
    missing, notes = result
    lines = []
    if missing:
        counts = {}
        for row in missing:
            counts[row['source_id']] = counts.get(row['source_id'], 0) + 1
        lines.append(f'{region}: {len(missing)} selected originals have no reviewed grid spacing, so their ft-v3 '
                     'contours would be withheld: ' + ', '.join(f'{k} {v}' for k, v in sorted(counts.items())))
    for ident, count in sorted(notes.items()):
        lines.append(f'{region}: note: {ident} has no per-original spacing review; {count} selected tiles draw '
                     'no ft-v3 contours (not pinned by this tool)')
    return lines


def _originals(out, region):
    path = Path(out) / region / 'select' / 'selection.json'
    files = json.loads(path.read_text(encoding='utf-8'))['files']
    return {row['id']: row['path'] for row in files if row.get('decision') == 'included' and row.get('id')}


def audit(out, region, missing):
    """Measure each unpinned original's grid spacing from the original raster itself."""
    import rasterio

    originals = _originals(out, region)
    rows = []
    for item in missing:
        sidecar = json.loads(Path(item['sidecar']).read_text(encoding='utf-8')) if item['sidecar'] else None
        # A row without a support raster points at the original, or at select's copy of it (coarse fill
        # dropped); the original the selection names is what gets measured and pinned either way.
        path = Path(originals.get(item['selection_id']) or item['grid'])
        digest = _sha256(path)
        if digest != item['original_sha256']:
            raise ValueError(f"{item['selection_id']}: original {path} hashes to {digest}, "
                             f"not {item['original_sha256']}")
        with rasterio.open(path) as raster:
            if raster.crs is None or not raster.crs.is_projected:
                raise ValueError(f"{item['selection_id']}: original {path} is not in a projected CRS")
            if raster.crs.linear_units not in ('metre', 'meter', 'm'):
                raise ValueError(f"{item['selection_id']}: original {path} is not in metres")
            x, y = raster.res
            # GDAL can carry float noise from a stored transform (CoNED 8658: 1.0000000000000013 x 1.0)
            if not x > 0 or not y > 0 or abs(x - y) > 1e-9 * max(x, y):
                raise ValueError(f"{item['selection_id']}: original {path} has non-square pixels {x} x {y}")
            transform = list(raster.transform)[:6]
            crs = str(raster.crs)
        if sidecar and 'source_transform' in sidecar and sidecar['source_transform'] != transform:
            raise ValueError(f"{item['selection_id']}: original transform differs from its sidecar")
        rows.append({**item, 'original': str(path), 'crs': crs, 'transform': transform,
                     'spacing_m': round(float(x), 9)})
    return rows


def write_pins(catalog_path, rows):
    """Add the pins by rewriting only each source's map block, so the rest of the file keeps its bytes."""
    raw = Path(catalog_path).read_text(encoding='utf-8')
    expected = json.loads(raw)
    by_id = {row['id']: row for row in expected['sources']}
    added = {}
    for row in sorted(rows, key=lambda row: row['original_sha256']):
        pins = by_id[row['source_id']][SPACING_MAP]
        old = pins.get(row['original_sha256'])
        if old is not None and old != row['spacing_m']:
            raise ValueError(f"{row['original_sha256']}: already pinned at {old}, measured {row['spacing_m']}")
        if old is None:
            pins[row['original_sha256']] = row['spacing_m']
            added.setdefault(row['source_id'], 0)
            added[row['source_id']] += 1
    for ident in added:
        marker = f'"id": {json.dumps(ident)},'
        if raw.count(marker) != 1:
            raise ValueError(f'{ident}: expected exactly one catalog row')
        key = f'"{SPACING_MAP}": {{'
        start = raw.index(key, raw.index(marker)) + len(key)
        stop = raw.index('}', start)
        line_start = raw.rindex('\n', 0, start) + 1
        indent = raw[line_start:start - len(key)]
        pins = by_id[ident][SPACING_MAP]  # existing pins keep their order; new ones follow, sorted
        body = ',\n'.join(f'{indent}  {json.dumps(k)}: {json.dumps(v)}' for k, v in pins.items())
        raw = raw[:start] + '\n' + body + '\n' + indent + raw[stop:]
    if json.loads(raw) != expected:
        raise ValueError('rewritten catalog does not parse to the expected pins; refusing to write it')
    Path(catalog_path).write_text(raw, encoding='utf-8')
    return sum(added.values())


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--region', required=True)
    parser.add_argument('--out', required=True, help='pipeline output root (the region has run select)')
    parser.add_argument('--catalog', default=str(ROOT / 'catalog' / 'sources.json'))
    parser.add_argument('--write', action='store_true', help='measure and pin the unpinned originals')
    parser.add_argument('--audit', help='with --write: private JSON audit of every measured original')
    args = parser.parse_args(argv)
    result = withheld(args.out, args.region, args.catalog)
    if result is None:
        print(f'{args.region}: no select/sources.json under {args.out}; run select first')
        return 2
    for line in summary(args.region, result):
        print(line)
    missing = result[0]
    if not missing:
        print(f'{args.region}: every per-original source row has a reviewed grid spacing')
        return 0
    if not args.write:
        print('pin them: ' + pin_command(sys.executable, Path(__file__).resolve(), args.region, args.out))
        return EXIT_UNPINNED
    try:
        rows = audit(args.out, args.region, missing)
        if args.audit:
            Path(args.audit).write_text(json.dumps({'region': args.region, 'originals': rows}, indent=2,
                                                   sort_keys=True) + '\n', encoding='utf-8')
        added = write_pins(args.catalog, rows)
    except ValueError as exc:
        print(f'{args.region}: REFUSED, catalog unchanged: {exc}')
        return 1
    spacings = sorted({row['spacing_m'] for row in rows})
    print(f'{args.region}: pinned {added} originals ({len(rows)} measured; spacings m: {spacings}) in {args.catalog}')
    print('next: PYTHONPATH=src python -m skippercast.platform.build; refresh the catalog hash in '
          'tests/unit/test_coast_recipe.py and tests/unit/test_sc_recipe_delta.py; open the data PR')
    return 0


if __name__ == '__main__':
    sys.exit(main())
