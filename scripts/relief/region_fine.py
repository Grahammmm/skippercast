#!/usr/bin/env python3
"""Submit one prepared-input relief chain through local-queue, never run a bake here.

Normalization, census preparation, source/spacing review and release are separate.
The submission lock retires nothing: local-queue has no duplicate-submission guard.
"""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import sys
import tempfile

sys.dont_write_bytecode = True
if __package__:
    from . import run_region as rr
else:
    import run_region as rr

Config, REGION_ID, under = rr.Config, rr.REGION_ID, rr.under
parse, load_inputs, resolve_options = rr.parse, rr.load_inputs, rr.resolve_options
input_problem, steps_through, stage_extras = rr.input_problem, rr.steps_through, rr.stage_extras

ROOT = Path(__file__).resolve().parents[2]
AGENT_WORK = Path.home() / 'agent-work'
QUEUE = AGENT_WORK / 'local-queue'
QUEUE_PYTHON = AGENT_WORK / 'tools/venv-pr816/bin/python'
DEFAULT_NODE = Path.home() / '.local/bin/node'
PHASES = ('tiles', 'contours', 'package', 'envelope')
# The served build of each region; its select receipt records the sources that build excluded.
SERVED_OUT = Path('/mnt/agentorange-backup/seafloor-data-2/relief-out')


def served_excludes(region):
    """Source ids the served build's select excluded ([] when the region has no served select receipt)."""
    path = SERVED_OUT / region / 'stages' / 'select.json'
    try:
        doc = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return []
    except (OSError, ValueError) as exc:
        raise ValueError(f'cannot read the served select receipt {path}: {exc}') from exc
    found = set()
    stack = [doc]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            for key, value in node.items():
                if key == 'exclude_sources':
                    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
                        raise ValueError(f'{path}: exclude_sources must be a list of source ids')
                    found.update(value)
                else:
                    stack.append(value)
        elif isinstance(node, list):
            stack.extend(node)
    return sorted(found)


def excludes_for(region, exclude, keep):
    """The --exclude-source ids for every phase. A source the served build excluded must be named
    either way: --exclude-source (as served) or --keep-source (a deliberate change), never dropped silently."""
    if overlap := sorted(set(exclude) & set(keep)):
        raise ValueError(f'both excluded and kept: {", ".join(overlap)}')
    if unnamed := [sid for sid in served_excludes(region) if sid not in exclude and sid not in keep]:
        flags = ' '.join(f'--exclude-source {sid}' for sid in unnamed)
        raise ValueError(f'the served {region} build excluded {", ".join(unnamed)}; pass {flags} to match it, '
                         'or --keep-source for each to include it on purpose')
    return sorted(set(exclude))


def validate(region, out, record, expected=None):
    cfg = Config()
    if not REGION_ID.fullmatch(region):
        raise ValueError('invalid region slug')
    if under(record, cfg.forbidden_root) or under(out, cfg.forbidden_root):
        raise ValueError('record or output under forbidden root')
    if not Path(out).is_dir():
        raise ValueError('output root must already exist')
    parser, args = parse([region, '--out', out, '--through', 'envelope', '--inputs', record])
    digest, pins = load_inputs(args, parser)
    if expected is not None and digest != expected:
        raise ValueError('input record changed after submission')
    required = {'census', 'provenance', 'coarse', 'water', 'basemap'}
    if not required <= pins.keys() or not args.norm or not args.coarse_source:
        raise ValueError('prepared record requires pinned census, provenance, coarse, water, basemap, norm and coarse_source')
    if not os.path.isabs(args.norm) or any(not os.path.isabs(getattr(args, name)) for name in pins):
        raise ValueError('prepared input and cache paths must be absolute')
    resolve_options(args, parser, pins)
    if under(args.norm, cfg.forbidden_root) or not Path(args.norm).is_dir():
        raise ValueError('normalized cache missing or forbidden')
    for name, pin in pins.items():
        if problem := input_problem(cfg, name, getattr(args, name), pin):
            raise ValueError(f'{name}: {problem}')
    census = json.loads(Path(args.census).read_text(), object_pairs_hook=rr.unique_object)
    if census.get('summary', {}).get('region') != region or not isinstance(census.get('files'), list):
        raise ValueError('census region mismatch or missing files')
    rows = [row for row in census['files'] if isinstance(row, dict) and str(row.get('family', '')).startswith('coned_')]
    if not rows:
        raise ValueError('census has no CoNED sources')
    for row in rows:
        path, sha = row.get('path'), row.get('sha256_receipt') or row.get('sha256')
        if not isinstance(path, str) or not os.path.isabs(path) or under(path, cfg.forbidden_root):
            raise ValueError('CoNED source must be an absolute allowed path')
        if not Path(path).is_file():
            raise ValueError(f'CoNED source missing: {path}')
        if sha is not None and (not isinstance(sha, str) or not rr.HEX64.fullmatch(sha)):
            raise ValueError('invalid CoNED source sha256')
        # select hashes unpinned originals and checks any normalized twin inside the queued run.
        # A native projected metre raster can be used without a normalized cache entry.
    return digest, args


def job_for(region, out, args, phase='tiles'):
    if not QUEUE_PYTHON.is_absolute() or not os.access(QUEUE_PYTHON, os.X_OK):
        raise ValueError(f'queue interpreter missing or not executable: {QUEUE_PYTHON}')
    if phase not in PHASES:
        raise ValueError('unknown phase')
    argv = [str(QUEUE_PYTHON), 'scripts/relief/run_region.py', region, '--out', out,
            '--through', phase, '--census', args.census, '--census-sha256', args.census_sha256,
            '--coarse', args.coarse, '--coarse-source', args.coarse_source, '--water', args.water,
            '--basemap', args.basemap, '--provenance', args.provenance, '--norm', args.norm]
    for source_id in getattr(args, 'exclude_source', None) or ():
        argv += ['--exclude-source', source_id]
    if args.coarse_date:
        argv += ['--coarse-date', args.coarse_date]
    if phase == 'envelope' and args.node:
        argv += ['--node', args.node]
    if phase == 'envelope' and args.shots_camera:
        argv += ['--shots-camera', *args.shots_camera]
    if phase == 'envelope' and args.qa_support:
        argv += ['--qa-support', args.qa_support]
    argv = [str(value) for value in argv]
    job = {'owner': 'AGE-2115', 'cwd': str(ROOT), 'argv': argv}
    if phase == 'tiles':
        job['short'] = {'est_min': 60, 'kind': 'trial'}
    return job


def advance(jobs, region, queue=None):
    queue = QUEUE if queue is None else queue
    todo, running = queue / 'todo', queue / 'running'
    # Lock the existing directory, shared by all submissions from this driver. No queue job is modified.
    fd = os.open(todo, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        prefix = f'age2585-fine-{region}'
        for directory in (todo, running):  # queue moves todo -> running; this order cannot miss a move
            for path in directory.iterdir():
                if path.suffix != '.json':
                    continue
                try:
                    other = json.loads(path.read_text())
                except FileNotFoundError:
                    continue  # queue may have moved it from todo to running
                except (OSError, ValueError) as exc:
                    raise ValueError(f'cannot inspect queue job {path.name}: {exc}') from exc
                argv = other.get('argv') if isinstance(other, dict) else None
                if not isinstance(argv, list) or not all(isinstance(arg, str) for arg in argv):
                    raise ValueError(f'cannot inspect queue job {path.name}: invalid argv')
                if any(path.name == f'{prefix}-{phase}.json' or
                       path.name.startswith(f'{prefix}-{phase}.') for phase in PHASES):
                    return f'WAIT {path.name}'
                if region in argv and any(Path(arg).name in ('run_region.py', 'region_fine.py') for arg in argv):
                    raise ValueError(f'region job already pending or running: {path.name}')
        completed = []
        for phase, job in zip(PHASES, jobs):
            stem = f'{prefix}-{phase}.'
            results = []
            for directory in (queue / 'done', queue / 'failed'):
                for path in directory.glob(stem + '*.json'):
                    match = re.fullmatch(re.escape(stem) + r'(\d{8}T\d{6})(?:-(\d+))?\.json', path.name)
                    if not match:
                        raise ValueError(f'unrecognized {phase} receipt: {path.name}')
                    results.append(((match[1], int(match[2] or 0)), directory.name, path))
            if results:
                _, state, path = max(results)
                result = json.loads(path.read_text())
                if state == 'failed':
                    raise ValueError(f'{phase} failed: {path.name}')
                if (result.get('rc') != 0 or type(result.get('rc')) is not int
                        or result.get('argv') != job['argv'] or result.get('cwd') != job['cwd']
                        or result.get('owner') != job['owner']):
                    raise ValueError(f'{phase} receipt does not match requested job: {path.name}')
                completed.append(True)
            else:
                completed.append(False)
        if all(completed):
            return 'DONE'
        index = completed.index(False)
        if any(completed[index + 1:]):
            raise ValueError('out-of-order queue receipts')
        phase, job = PHASES[index], jobs[index]
        tmpfd, tmp = tempfile.mkstemp(prefix='.fine-', suffix='.tmp', dir=todo)
        try:
            with os.fdopen(tmpfd, 'w') as handle:
                json.dump(job, handle, indent=1, sort_keys=True)
                handle.write('\n')
            os.link(tmp, todo / (prefix + '-' + phase + '.json'))
        finally:
            os.unlink(tmp)
        return f'QUEUED {phase}'
    finally:
        os.close(fd)


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('region')
    p.add_argument('--out', required=True)
    p.add_argument('--inputs', required=True)
    p.add_argument('--node', default=str(DEFAULT_NODE), help='Node executable for envelope shots')
    p.add_argument('--shots-camera', nargs=2, metavar=('LON', 'LAT'))
    p.add_argument('--exclude-source', action='append', default=[], metavar='REGISTRY_ID',
                   help='exclude this source in select (every phase); name each source the served build excluded')
    p.add_argument('--keep-source', action='append', default=[], metavar='REGISTRY_ID',
                   help='include a source the served build excluded, on purpose')
    p.add_argument('--dry-run', action='store_true')
    a = p.parse_args(argv)
    out, record = (os.path.abspath(os.path.expanduser(v)) for v in (a.out, a.inputs))
    try:
        _, args = validate(a.region, out, record)
        args.node, args.shots_camera = a.node, a.shots_camera
        args.exclude_source = excludes_for(a.region, a.exclude_source, a.keep_source)
        jobs = [job_for(a.region, out, args, phase) for phase in PHASES]
        if a.dry_run:
            print(json.dumps(jobs, indent=1, sort_keys=True))
            print('runner stages: ' + ' -> '.join(stage if not attest else f'status:{attest}'
                  for stage, attest in steps_through('envelope', stage_extras(args, Path(out)))))
            print('runner invocations: tiles -> contours -> package -> envelope (native queue jobs)')
            print('Prepared normalized sources and reviewed spacing required; no handoff or release.')
        else:
            if rr.terrain_only(a.region):
                raise ValueError('terrain-only package does not bind the contour output')
            print(advance(jobs, a.region))
        return 0
    except (OSError, ValueError, TypeError, AttributeError) as exc:
        print(f'region_fine: refused: {exc}', file=sys.stderr)
        return 3


if __name__ == '__main__':
    sys.exit(main())
