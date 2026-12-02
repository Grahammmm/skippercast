#!/usr/bin/env python3
"""Report release-region config readiness without running or publishing relief.

With --out OUT it also reads the pipeline output, read only: census (staged or missing), chain (the
furthest done stage, then the first non-done one), live (the newest live-check verdict) and next (the
first stage to run). `ready` stays config-only.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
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


def _census(region):
    path = region.dir / 'census.json'
    if not path.is_file():
        return 'missing'
    try:
        return f'ok {receipts.sha256_file(path)[:12]}'
    except OSError as error:
        return _invalid(error)


def _chain(region):
    """(chain, next) from the receipts module's done rule; nothing is re-derived here.

    ``receipts.chain`` probes a failed attempt's stage lock with flock. That would take a lock,
    so the probe is answered "not locked" for this read: a running attempt shows as failed.
    """
    stages, scoped = _stages()
    read_receipt = receipts.read_receipt

    def read_for_status(path):
        # Decode errors happen before the receipt reader's JSON error handler.
        # Give the done rule its usual per-receipt error so it retains the stage and scope.
        try:
            return read_receipt(path)
        except UnicodeDecodeError:
            raise receipts.ReceiptError(f'{path.name}: not UTF-8') from None

    try:
        with (patch.object(receipts, 'is_locked', lambda path: False),
              patch.object(receipts, 'read_receipt', read_for_status)):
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
    found = []
    for path in region.dir.glob('live/*/live.json'):
        if path.is_file():
            found.append((path.stat().st_mtime_ns, str(path), path))
    if not found:
        return 'unchecked'
    mtime_ns, _, path = max(found)
    try:
        doc = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as error:
        return _invalid(error)
    if not isinstance(doc, dict) or doc.get('region') != region.id or doc.get('verdict') not in ('PASS', 'FAIL'):
        return _invalid('live receipt needs this region and a PASS or FAIL verdict')
    return f'{doc["verdict"]} {datetime.fromtimestamp(mtime_ns / 1e9, timezone.utc).date().isoformat()}'


def _pipeline(out, region_id):
    region = receipts.Region(out, region_id)
    chain, following = _chain(region)
    return dict(zip(OUT_COLUMNS, (_census(region), chain, _live(region), following)))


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
