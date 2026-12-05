#!/usr/bin/env python3
"""Report release-region config readiness without running or publishing relief.

With --out OUT it also reads the pipeline output, read only: census (staged or missing), chain (the
furthest done stage, then the first non-done one), live (the newest live-check verdict) and next (the
first stage to run). Output paths must stay inside OUT without traversing symlinks below it.
`ready` stays config-only.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import stat
from unittest.mock import patch

from skippercast import validate
from skippercast.relief import package, receipts, render_config

COLUMNS = ('region', 'region_json', 'coast_json', 'render', 'style', 'previews', 'ready')
# Added by --out: what the pipeline output holds, never part of `ready`.
OUT_COLUMNS = ('census', 'chain', 'live', 'next')
INDEX = 'dist/regions/index.json'
# A scoped stage counts through its release scope, as rebuild_scope_check requires it.
RELEASE_SCOPE = 'public'
COMPLETE = 'envelope -> R8'


def _read(path):
    return package.decode_document(path.read_bytes())


def _invalid(error):
    return f'invalid: {str(error).splitlines()[0]}'


def _release_regions(root):
    rows = _read(root / INDEX).get('regions')
    if not isinstance(rows, list) or not rows:
        raise ValueError('expected a nonempty regions list')
    ids = []
    for row in rows:
        region = row.get('id') if isinstance(row, dict) else None
        if not isinstance(region, str) or not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,63}', region):
            raise ValueError('invalid release region id')
        if region in ids:
            raise ValueError(f'duplicate release region id {region}')
        ids.append(region)
    return ids


def _region(path, region_id):
    try:
        region = _read(path)
        errors = validate.errors('region', region)
        if errors:
            return _invalid(errors[0]), None
        if region['id'] != region_id:
            return _invalid(f'id must equal {region_id}'), None
    except FileNotFoundError:
        return 'missing', None
    except (ValueError, OSError, validate.MissingDependency) as error:
        return _invalid(error), None
    return 'ok', region


def _coast(path, region_id):
    try:
        coast = _read(path)
    except FileNotFoundError:
        return 'missing'
    except (ValueError, OSError) as error:
        return _invalid(error)
    if coast.get('slug') != region_id:
        return _invalid(f'slug must equal {region_id}')
    depth = coast.get('depth_target_ft')
    if not isinstance(depth, (int, float)) or depth < 300:
        return _invalid('depth_target_ft must be at least 300')
    sources = coast.get('sources')
    if not isinstance(sources, list) or not all(isinstance(source, str) for source in sources):
        return _invalid('sources must be a list of source ids')
    reviews = coast.get('source_review_status')
    if not isinstance(reviews, dict):
        return _invalid('source_review_status must be an object')
    for source in sources:
        if source not in reviews:
            return _invalid(f'missing source_review_status for {source}')
    for source in sources:
        if reviews[source] != 'approved':
            return f'review: {source}={reviews[source]}'
    return 'ok'


def _render(region_id, region):
    try:
        # Use the same loader as previews(), but check the validated window list
        # independently: previews() itself refuses an unavailable style pin.
        config = render_config._config(region_id)
    except (OSError, ValueError, ImportError) as error:
        return _invalid(error), 'invalid: render config required', 'invalid: render config required', []
    if config is None:
        return 'missing', 'missing', 'missing', []
    try:
        render_config.resolve_style(region_id)
        style = 'ok'
    except (OSError, ValueError, KeyError, TypeError) as error:
        rejected, separator, version = str(error).partition(': ')
        style = (f'unavailable style {version}' if separator and rejected == 'unavailable render style'
                 else _invalid(error))
    outside = []
    if region is not None:
        west, south, east, north = region['fishing_bounds']
        for window in config['previews']:
            lon, lat = window['center']
            if not (west <= lon <= east and south <= lat <= north):
                outside.append(window['id'])
    notes = ['outside fishing_bounds: ' + ', '.join(outside)] if outside else []
    return 'ok', style, 'ok', notes


def _row(root, region_id):
    folder = root / 'regions' / region_id
    region_status, region = _region(folder / 'region.json', region_id)
    coast = _coast(folder / 'coast.json', region_id)
    render, style, previews, notes = _render(region_id, region)
    checks = (region_status, coast, render, style, previews)
    ready = 'yes' if all(status == 'ok' for status in checks) else 'no'
    return dict(zip(COLUMNS, (region_id, *checks, ready)), notes=notes)


def _stages():
    """The runner's stage order and scoped stages (imported lazily; this file also runs as a script).

    The opt-in survey stages (run_region.py --survey) get no place of their own, as in
    relief_rollout_status.py: receipts do not say which survey choice a run made, so a region run
    with the default ``--survey none`` would otherwise never be complete. A survey stage that
    inventory takes is still checked as inventory's upstream by the receipts done rule.
    """
    try:
        from .run_region import SCOPED_STAGES, STAGES, SURVEY_STAGES
    except ImportError:
        from run_region import SCOPED_STAGES, STAGES, SURVEY_STAGES
    return tuple(stage for stage in STAGES if stage not in SURVEY_STAGES), SCOPED_STAGES


class _OutRegion(receipts.Region):
    """Read from an admitted OUT descriptor. Refuse all symlinks below it."""

    out_fd: int | None = None

    @contextmanager
    def open(self):
        fd = self.out_fd = os.open(self.out_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            yield
        finally:
            os.close(fd)
            self.out_fd = None

    def locked(self, stage, scope):
        # The normal probe can flock/create a lock. Status never takes one.
        return False

    @staticmethod
    def _info(directory, name):
        info = os.stat(name, dir_fd=directory, follow_symlinks=False)
        if stat.S_ISLNK(info.st_mode):
            raise receipts.ReceiptError('symlink below OUT')
        return info

    def _parts(self, path):
        if not path.is_relative_to(self.out_root) or '..' in path.parts or '\0' in str(path):
            raise receipts.ReceiptError('path is not confined to OUT')
        return path.relative_to(self.out_root).parts

    @contextmanager
    def directory(self, path):
        parts = self._parts(path)
        # Each open is relative to a pinned directory, with O_NOFOLLOW even if
        # an entry changed after _info. Never re-open a checked pathname.
        root_fd = self.out_fd
        if root_fd is None:
            raise receipts.ReceiptError('OUT is not open')
        fd = os.dup(root_fd)
        try:
            for part in parts:
                self._info(fd, part)
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                os.close(fd)
                fd = child
            yield fd
        finally:
            os.close(fd)

    def names(self, path):
        try:
            with self.directory(path) as fd:
                return os.listdir(fd)
        except (FileNotFoundError, NotADirectoryError):
            return []

    def _receipt_names(self):
        return (name for name in self.names(self.stages_dir) if name.endswith('.json'))

    def file_info(self, path):
        with self.directory(path.parent) as directory:
            info = self._info(directory, path.name)
            if not stat.S_ISREG(info.st_mode):
                raise FileNotFoundError
            return info

    @contextmanager
    def file(self, path):
        with self.directory(path.parent) as directory:
            if not stat.S_ISREG(self._info(directory, path.name).st_mode):
                raise FileNotFoundError
            fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise receipts.ReceiptError('not a regular OUT file')
            yield stream, info

    def read(self, path):
        try:
            with self.file(path) as (stream, _):
                return receipts._decode_receipt(path, stream.read().decode('utf-8'))
        except (FileNotFoundError, NotADirectoryError):
            return None
        except UnicodeDecodeError:
            raise receipts.ReceiptError(f'{path.name}: not UTF-8') from None

    def output_problem(self, output):
        path = self.resolve(output['path'])
        self._parts(path)
        try:
            with self.file(path) as (stream, info):
                if (info.st_size != output['bytes']
                        or hashlib.file_digest(stream, 'sha256').hexdigest() != output['sha256']):
                    return 'output changed'
        except (FileNotFoundError, NotADirectoryError):
            return 'output missing'
        return None


def _census(region):
    try:
        with region.file(region.dir / 'census.json') as (stream, _):
            return f'ok {hashlib.file_digest(stream, "sha256").hexdigest()[:12]}'
    except (FileNotFoundError, NotADirectoryError):
        return 'missing'
    except (OSError, receipts.ReceiptError) as error:
        return _invalid(error)


def _chain(region):
    """(chain, next) from the receipts module's done rule; nothing is re-derived here.

    The read-only region never probes a stage lock: a running attempt shows as failed.
    """
    stages, scoped = _stages()
    try:
        verdicts = dict(receipts.chain(region))
    except (OSError, receipts.ReceiptError) as error:
        return _invalid(error), _invalid(error)
    furthest = 'none'
    for stage in stages:
        verdict = verdicts.get(f'{stage}.{RELEASE_SCOPE}' if stage in scoped else stage)
        if verdict is not None and verdict.done:
            furthest = stage
            continue
        state = verdict.state if verdict is not None else 'missing'
        chain = furthest if state == 'missing' else f'{furthest} {state}:{stage}'
        return chain, (f'invalid:{stage}' if state == 'invalid' else stage)
    return furthest, COMPLETE


def _live(region):
    """The newest ``live/<generation>/live.json`` verdict with its file date (UTC).

    live.json carries no timestamp, so the date is the file's modification date: a hint, not an attestation.
    """
    try:
        found = []
        live = region.dir / 'live'
        for generation in region.names(live):
            path = live / generation / 'live.json'
            try:
                found.append((region.file_info(path).st_mtime_ns, path))
            except (FileNotFoundError, NotADirectoryError):
                continue
        if not found:
            return 'unchecked'
        _, path = max(found)
        with region.file(path) as (stream, info):
            doc = json.loads(stream.read().decode('utf-8'))
        mtime_ns = info.st_mtime_ns
    except (OSError, ValueError) as error:
        return _invalid(error)
    if not isinstance(doc, dict) or doc.get('region') != region.id or doc.get('verdict') not in ('PASS', 'FAIL'):
        return _invalid('live receipt needs this region and a PASS or FAIL verdict')
    return f'{doc["verdict"]} {datetime.fromtimestamp(mtime_ns / 1e9, timezone.utc).date().isoformat()}'


def _pipeline(out, region_id):
    region = _OutRegion(out, region_id)
    try:
        with region.open():
            chain, following = _chain(region)
            return dict(zip(OUT_COLUMNS, (_census(region), chain, _live(region), following)))
    except OSError as error:
        return dict.fromkeys(OUT_COLUMNS, _invalid(error))


def _print_table(rows, columns=COLUMNS):
    lines = [columns, *([row[column] for column in columns] for row in rows)]
    widths = [max(map(len, column)) for column in zip(*lines)]
    for line, notes in zip(lines, [[], *(row['notes'] for row in rows)]):
        text = '  '.join(cell.ljust(width) for cell, width in zip(line, widths)).rstrip()
        print(text + ('  notes: ' + '; '.join(notes) if notes else ''))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument('--json', action='store_true', help='emit a JSON array instead of a table')
    parser.add_argument('--out', type=Path, help='pipeline output root OUT: add census, chain, live and next '
                        '(read only; `ready` stays config-only)')
    parser.add_argument('regions', metavar='REGION', nargs='*')
    args = parser.parse_intermixed_args(argv)
    root = args.root.resolve()
    if args.out is not None and not args.out.is_dir():
        parser.error(f'--out {args.out}: not a directory')
    try:
        release = _release_regions(root)
    except FileNotFoundError:
        parser.error(f'{INDEX}: missing')
    except (OSError, ValueError) as error:
        parser.error(f'{INDEX}: {_invalid(error)}')

    rows = []
    # render_config's root argument is a style directory, not a repository.
    # Its normal repo_root() hook honors SKIPPERCAST_ROOT for both reads.
    with patch.dict(os.environ, {'SKIPPERCAST_ROOT': str(root)}):
        for region_id in args.regions or release:
            if region_id in release:
                row = _row(root, region_id) | (_pipeline(args.out, region_id) if args.out is not None else {})
            else:
                row = dict(zip(COLUMNS, (region_id, *('invalid: not a release region',) * 5,
                                         'not a release region')), notes=[])
                if args.out is not None:
                    row |= dict.fromkeys(OUT_COLUMNS, 'invalid: not a release region')
            rows.append(row)
    if args.json:
        print(json.dumps(rows, indent=2))
    else:
        _print_table(rows, COLUMNS + OUT_COLUMNS if args.out is not None else COLUMNS)
    return int(any(row['ready'] != 'yes' for row in rows))


if __name__ == '__main__':
    raise SystemExit(main())
