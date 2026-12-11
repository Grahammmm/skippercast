#!/usr/bin/env python3
"""Write a copy of a census whose row paths no longer cross a symlink.

select refuses an input path that crosses a symlink (``symlink input refused``) and run_region then
holds right after select. Census files written before seafloor-data-1 became a symlink still name
paths through it, so every region built from one holds (Point Arena-Bodega, AGE-2585 427c75c7).

    python3 scripts/relief/census_realpaths.py --census CENSUS --to NEW_CENSUS

Each row whose ``path`` crosses a symlink gets the real file's path, but only when that file has the
row's ``size`` and its SHA-256 equals every hash the row records (``sha256``, ``sha256_receipt``; at
least one). Any mismatch, missing file or unhashed row refuses the whole run and writes nothing.
Other rows and fields are kept. ``--to`` must not exist yet; the original census is not changed.
The printed ``--census``/``--census-sha256`` pair goes on the next run_region command.
"""

import argparse
import hashlib
import json
import os
import stat
import sys
from pathlib import Path

HASH_KEYS = ('sha256', 'sha256_receipt')


def crosses_symlink(path):
    """True when the path or any parent of it is a symlink."""
    path = Path(path).expanduser().absolute()
    for part in (*reversed(path.parents), path):
        try:
            if stat.S_ISLNK(part.lstat().st_mode):
                return True
        except FileNotFoundError:
            return False
    return False


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def real_path(row):
    """The row's path resolved to its real file, after proving it is the same file the census recorded."""
    old = Path(row['path']).expanduser().absolute()
    real = old.resolve(strict=True)
    if not real.is_file():
        raise ValueError(f'{old}: resolves to {real}, which is not a file')
    hashes = {row[key] for key in HASH_KEYS if row.get(key)}
    if not hashes:
        raise ValueError(f'{old}: the census records no SHA-256 for this row, so the real file cannot be proven the same')
    if real.stat().st_size != row.get('size'):
        raise ValueError(f'{old}: real file {real} has size {real.stat().st_size}, census says {row.get("size")}')
    actual = sha256(real)
    if hashes != {actual}:
        raise ValueError(f'{old}: real file {real} has SHA-256 {actual}, census says {", ".join(sorted(hashes))}')
    return str(real)


def rebind(doc):
    """Rewrite symlink-crossing row paths in place; return (rebound, kept) row counts."""
    rows = doc.get('files') if isinstance(doc, dict) else None
    if not isinstance(rows, list):
        raise ValueError('census has no files list')
    rebound = 0
    for row in rows:
        if isinstance(row, dict) and isinstance(row.get('path'), str) and crosses_symlink(row['path']):
            row['path'] = real_path(row)
            rebound += 1
    return rebound, len(rows) - rebound


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--census', required=True, type=Path, help='census.json to copy')
    parser.add_argument('--to', required=True, type=Path, help='new census path (must not exist)')
    args = parser.parse_args(argv)
    if args.to.exists() or args.to.is_symlink():
        parser.error(f'{args.to} already exists; pick a new path')
    try:
        doc = json.loads(args.census.read_bytes())
        rebound, kept = rebind(doc)
    except (OSError, ValueError, KeyError) as exc:
        print(f'census_realpaths: refused, nothing written: {exc}', file=sys.stderr)
        return 1
    if not rebound:
        print(f'census_realpaths: no row of {args.census} crosses a symlink; use it as is', file=sys.stderr)
        return 1
    encoded = (json.dumps(doc, sort_keys=True, separators=(',', ':')) + '\n').encode()
    fd = os.open(args.to, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, 'wb') as handle:
            handle.write(encoded)
    except OSError:
        args.to.unlink(missing_ok=True)
        raise
    digest = hashlib.sha256(encoded).hexdigest()
    print(f'census_realpaths: rebound {rebound} rows to their real files ({kept} kept) -> {args.to}')
    print(f'run_region: --census {args.to} --census-sha256 {digest}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
