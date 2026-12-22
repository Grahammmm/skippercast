#!/usr/bin/env python3
"""Preview relief rebuilds from receipts; do not run stages or verify their outputs."""
import argparse
from importlib import import_module
from importlib.util import find_spec
import json
import os
from pathlib import Path
import stat
import sys

# Hash this checkout's code, as region.py writes receipts from it, not another editable install.
source_root = Path(__file__).resolve().parents[2] / 'src'
if (source_root / 'skippercast' / 'relief' / 'receipts.py').is_file():
    sys.path.insert(0, str(source_root))

from skippercast.platform.depth_contours import FT_V2, FT_V3, M_V1  # noqa: E402
from skippercast.relief import rebuild_plan, receipts  # noqa: E402

if __package__:
    from .run_region import STAGES, SURVEY_STAGES
else:
    from run_region import STAGES, SURVEY_STAGES

HEAVY = {'mosaic', 'tiles'}
# The checkout whose stages the next run executes (run_region and region_fine run from here too).
CHECKOUT = Path(__file__).resolve().parents[2]


def _stage_digests():
    """Hash the installed code once, using the exact receipt producer labels."""
    from skippercast.relief import package, qa

    package_file = ('package.py', package.__file__)
    # These five stages own their receipts in main(), not region.py's build adapter.
    # Select hashes its own file, normalize_window.py (twin coverage) and coarse_fill.py; locate them without
    # loading the GIS stack.
    specs = [(name, find_spec(f'skippercast.relief.{name}'))
             for name in ('select', 'normalize_window', 'coarse_fill')]
    if any(spec is None or spec.origin is None for _, spec in specs):
        raise receipts.ReceiptError('select has no installed source file')
    current = {'select': receipts.stage_digest([(f'{name}.py', spec.origin) for name, spec in specs])}
    for stage in STAGES:
        if stage == 'select':
            continue
        module = import_module(f'skippercast.relief.{stage}')
        if stage == 'package':
            files = package.code_files()
        elif stage in ('digests', 'envelope'):
            files = [(f'{stage}.py', module.__file__), package_file]
        elif stage == 'qa':
            files = qa.code_files()
        else:
            files = receipts.module_code_files(module)
        digest = receipts.stage_digest(files)
        for scope in getattr(module, 'SCOPES', (None,)):
            current[receipts.Ref(stage, scope).key] = digest
    return current


def _checkout_of(path):
    """The skippercast checkout (a parent with .git and the receipts module) holding ``path``, or None."""
    for parent in path.parents:
        if (parent / '.git').exists() and (parent / 'src/skippercast/relief/receipts.py').is_file():
            return parent
    return None


def _input_hasher(location, memo, checkout=None):
    """Read-only sha256 of a recorded input, ``None`` when it is no file; memoised by real path.

    Only a genuinely absent path (or a non-file) is ``None``. Path.is_file() would also turn a
    PermissionError into False, so stat directly and let access errors reach the CLI.

    Stages read repository files (catalog/sources.json, regions/<region>/region.json, the catalogue
    chart, the pointer schema) from the checkout that runs them and record them by absolute path.
    A receipt written from another checkout names that checkout's copy, which still hashes as
    recorded, while the next run reads ``checkout``'s copy (default CHECKOUT) by default. A caller
    can instead pass that old path explicitly (run_region --region-config / --provenance), and the
    planner does not know which the next run reads. So when ``checkout`` has the same relative path
    and its content differs from the recorded copy, the input is reported as changed (a value no
    receipt records): one of the two copies the run may read no longer matches. Equal copies give
    their common hash; a recorded copy that is gone gives this checkout's (an explicit missing path
    fails the run, it cannot be reused); an input only in the other checkout keeps its path.
    """
    checkout = CHECKOUT if checkout is None else checkout

    def file_hash(path):
        if path not in memo:
            try:
                is_file = stat.S_ISREG(os.stat(path).st_mode)
            except (FileNotFoundError, NotADirectoryError):
                is_file = False
            memo[path] = receipts.sha256_file(path) if is_file else None
        return memo[path]

    def hasher(recorded):
        path = location.resolve(recorded)
        other = _checkout_of(path) if Path(recorded).is_absolute() else None
        if other is None or other == checkout or not (checkout / path.relative_to(other)).is_file():
            return file_hash(path)
        here, there = file_hash(checkout / path.relative_to(other)), file_hash(path)
        if there is None or here == there:
            return here
        return f'differs:{there}:{here}'  # the copies differ, so at most one still has the recorded hash
    return hasher


def _region_plan(out, region, current, memo=None, *, default=None, pin=None, survey=(), upstream=None,
                 contour_metre=None):
    """``survey`` names the opt-in survey stages this run selects (run_region's ``--survey``).

    A survey stage is planned only when it is selected, has a receipt, or a receipt takes it
    upstream (plan() adds such links itself, as ``missing`` without a receipt); otherwise a
    region that never runs them would always show two missing rebuilds. ``upstream`` is the
    run's own direct links per stage (rebuild_plan.plan's ``current['upstream']``).
    """
    # run_region's dry run calls this without a memo; each call then hashes for itself.
    memo = {} if memo is None else memo
    # Region.keys() globs, which can hide permission errors as an empty directory.
    # A missing stages directory is normal for a region that has not been run.
    location = receipts.Region(out, region)
    try:
        with os.scandir(location.stages_dir):
            pass
    except FileNotFoundError:
        pass
    docs = rebuild_plan.load_receipts(out, region)
    styles = rebuild_plan.style_digests(region, default=default, pin=pin)
    params = {}
    if contour_metre is not None:
        params['nearshore_vectors.public'] = {'set': M_V1 if contour_metre else None}
        # Only compare a selected set or a switch back from metres. Legacy receipts
        # without a set keep their original implicit-default plan.
        if contour_metre or docs.get('contours', {}).get('params', {}).get('set') == M_V1:
            legacy_set = FT_V2 if styles['contours'] is None else FT_V3
            params['contours'] = {'set': M_V1 if contour_metre else legacy_set}
    # Compare existing scoped receipts too, even if the current runner doesn't emit that scope.
    by_stage = {key.partition('.')[0]: digest for key, digest in current.items()}
    digests = {key: digest for key, digest in current.items()
               if key.partition('.')[0] not in SURVEY_STAGES or key.partition('.')[0] in survey}
    for key in docs:
        stage = key.partition('.')[0]
        if stage in by_stage:
            digests[key] = by_stage[stage]
    return rebuild_plan.plan(docs, {'stage_digest': digests, 'style': styles, 'upstream': upstream or {},
                                    'params': params},
                             _input_hasher(location, memo))


def main(argv=None):
    parser = argparse.ArgumentParser(prog='rebuild_plan.py', description=__doc__)
    parser.add_argument('--out', required=True, type=Path, help='existing relief output root')
    parser.add_argument('--json', action='store_true', help='print one JSON document')
    parser.add_argument('--style-default', metavar='VERSION', help='simulate a different default style')
    parser.add_argument('--style-pin', metavar='REGION=VERSION', action='append', default=[],
                        help='simulate a pin for a requested region (repeatable)')
    parser.add_argument('regions', metavar='REGION', nargs='+')
    args = parser.parse_intermixed_args(argv)

    pins = {}
    for assignment in args.style_pin:
        region, _, version = assignment.partition('=')
        if not region or not version or '=' in version:
            parser.error('--style-pin requires REGION=VERSION')
        if region not in args.regions:
            parser.error(f'--style-pin region not in report: {region}')
        if region in pins:
            parser.error(f'duplicate --style-pin for region: {region}')
        pins[region] = version

    try:
        out = args.out.expanduser()
        with os.scandir(out):
            pass
        current = _stage_digests()
        memo = {}
        blocks = [
            {'region': region, 'stages': _region_plan(out, region, current, memo,
                                                     default=args.style_default, pin=pins.get(region))}
            for region in args.regions
        ]
    except (OSError, ValueError) as exc:
        parser.error(str(exc))

    heavy = sum(row['action'] == 'rebuild' and row['stage'].partition('.')[0] in HEAVY
                for block in blocks for row in block['stages'])
    summary = {'regions': len(blocks), 'rebuild_heavy': heavy}
    if args.json:
        print(json.dumps({'regions': blocks, 'summary': summary}))
    else:
        for block in blocks:
            print(f"region {block['region']}")
            for row in block['stages']:
                reasons = ', '.join(row['reasons']) or '-'
                print(f"  {row['stage']}  {row['action']}  {reasons}")
        print(f'regions={len(blocks)} rebuild_heavy={heavy}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
