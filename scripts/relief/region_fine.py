#!/usr/bin/env python3
"""Submit one prepared-input relief chain through local-queue, never run a bake here.

Normalization, census preparation, source/spacing review and release are separate.
The submission lock retires nothing: local-queue has no duplicate-submission guard.
"""
import argparse
import fcntl
import hashlib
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
# The served pointer names the served package generation; its stage receipts (usually under
# SERVED_OUT/<region>/stages, --served-out otherwise) lead from that package up to the select it used.
POINTERS = ROOT / 'catalog' / 'relief'
SERVED_OUT = Path('/mnt/agentorange-backup/seafloor-data-2/relief-out')


def stage_record(stages, stage, generation):
    """The receipt of one stage generation: the current record or one kept in generation_history."""
    path = stages / f'{stage}.json'
    try:
        doc = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as exc:
        raise ValueError(f'cannot read the stage receipt {path}: {exc}') from exc
    history = doc.get('generation_history') if isinstance(doc, dict) else None
    # receipts.run_stage writes a map keyed by generation. Older records can
    # carry a list. Never substitute a newer (unserved) select for the pin.
    if isinstance(history, dict):
        history = [history.get(generation)]
    for rec in [doc, *(history if isinstance(history, list) else ())]:
        if (isinstance(rec, dict) and rec.get('generation') == generation
                and rec.get('stage') == stage and rec.get('status') == 'ok'):
            return rec
    return None


def served_select(stages, generation):
    """Walk upstream from the served package generation to the select record it was built from."""
    todo, seen = [('package', generation)], set()
    while todo:
        stage, gen = todo.pop()
        if (stage, gen) in seen or not isinstance(gen, str):
            continue
        seen.add((stage, gen))
        rec = stage_record(stages, stage, gen)
        if rec is None:
            continue
        if stage == 'select':
            return rec
        todo += [(up.get('stage'), up.get('generation')) for up in rec.get('upstream') or () if isinstance(up, dict)]
    return None


def served_excludes(region, served_out=None):
    """Source ids the served build's own select excluded; [] when the region has no served pointer.
    Refuses when the served select generation cannot be established from the receipts."""
    pointer = POINTERS / f'{region}.json'
    try:
        generation = json.loads(pointer.read_text(encoding='utf-8')).get('generation')
    except FileNotFoundError:
        return []
    except (OSError, ValueError, AttributeError) as exc:
        raise ValueError(f'cannot read the served pointer {pointer}: {exc}') from exc
    if not isinstance(generation, str) or not rr.HEX64.fullmatch(generation):
        raise ValueError(f'{pointer}: no served package generation')
    stages = Path(served_out or SERVED_OUT) / region / 'stages'
    rec = served_select(stages, generation)
    if rec is None:
        raise ValueError(f'cannot establish the served {region} select: package {generation[:12]} does not lead to '
                         f'a select receipt under {stages}; pass --served-out with the output root that built it')
    value = (rec.get('params') or {}).get('exclude_sources') or []
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise ValueError(f'{stages}/select.json: exclude_sources must be a list of source ids')
    return sorted(set(value))


def excludes_for(region, exclude, keep, served_out=None):
    """The --exclude-source ids for every phase. A source the served build excluded must be named
    either way: --exclude-source (as served) or --keep-source (a deliberate change), never dropped silently."""
    if overlap := sorted(set(exclude) & set(keep)):
        raise ValueError(f'both excluded and kept: {", ".join(overlap)}')
    if unnamed := [sid for sid in served_excludes(region, served_out) if sid not in exclude and sid not in keep]:
        flags = ' '.join(f'--exclude-source {sid}' for sid in unnamed)
        raise ValueError(f'the served {region} build excluded {", ".join(unnamed)}; pass {flags} to match it, '
                         'or --keep-source for each to include it on purpose')
    return sorted(set(exclude))


def served_survey(region):
    """The --survey value matching the served pointer's survey layers; 'none' when it has none or no pointer."""
    pointer = POINTERS / f'{region}.json'
    try:
        doc = json.loads(pointer.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return 'none'
    except (OSError, ValueError) as exc:
        raise ValueError(f'cannot read the served pointer {pointer}: {exc}') from exc
    if not isinstance(doc, dict) or not doc.get('survey_detail'):
        return 'none'
    return 'detail-and-gap' if doc.get('survey_gap') else 'detail'


ZONE_DETAIL = 'layers/public/zone/detail.geojson'


def built_zone_tiers(region, out):
    """The tiers of the zone detail OUT's zone.public receipt attests; None before zone has run there."""
    rdir = Path(out) / region
    try:
        receipt = json.loads((rdir / 'stages' / 'zone.public.json').read_text(encoding='utf-8'))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as exc:
        raise ValueError(f'cannot read the zone receipt under {rdir}: {exc}') from exc
    if (not isinstance(receipt, dict) or receipt.get('status') != 'ok' or receipt.get('region') != region
            or receipt.get('scope') != 'public' or receipt.get('stage') != 'zone'):
        raise ValueError(f'{region}: no successful public zone receipt')
    rows = [row for row in receipt.get('outputs') or () if isinstance(row, dict) and row.get('path') == ZONE_DETAIL]
    if len(rows) != 1:
        raise ValueError(f'{region}: zone receipt must attest one detail')
    detail = rdir / ZONE_DETAIL
    if detail.resolve(strict=True) != detail.absolute():
        raise ValueError(f'{region}: zone detail crosses a symlink')
    data = detail.read_bytes()
    if len(data) != rows[0].get('bytes') or hashlib.sha256(data).hexdigest() != rows[0].get('sha256'):
        raise ValueError(f'{rdir / ZONE_DETAIL} changed since its receipt')
    doc = json.loads(data)
    features = doc.get('features') if isinstance(doc, dict) else None
    if not isinstance(features, list) or not features:
        raise ValueError(f'{region}: empty or invalid zone detail')
    tiers = set()
    for feature in features:
        props = feature.get('properties') if isinstance(feature, dict) else None
        tier = props.get('tier') if isinstance(props, dict) else None
        if tier not in ('1m-measured', '2m', '5m', 'estimated', 'none'):
            raise ValueError(f'{region}: missing or unknown zone tier')
        tiers.add(tier)
    return tiers


def default_survey(region, out):
    """The served survey layers, except a gap companion once this OUT's zone detail has no tier-none area next to
    surveyed area: survey_gap refuses that detail ("ship no gap companion"), and release may drop the served gap.
    An all no-survey zone refuses: survey_gap ships no companion for it and release keeps a served gap while any
    no-survey area is left (prepare_first_central_preview.no_survey_left), so no --survey value could release."""
    survey = served_survey(region)
    if survey == 'detail-and-gap' and (tiers := built_zone_tiers(region, out)) is not None:
        if tiers == {'none'}:
            raise ValueError(f'{region}: this OUT\'s zone detail is all no-survey area, so survey_gap ships no '
                             'companion and a replacement cannot drop the served gap; this fine build cannot '
                             'release as it is')
        if 'none' not in tiers:
            return 'detail'
    return survey


def fresh_root(out, cfg):
    """A single new directory on the mounted backup. No recursive mkdir or chmod on exFAT."""
    root = Path(out)
    parent = Path(cfg.backup_path) / 'seafloor-data-2'
    if root.parent != parent or not cfg.is_mount(cfg.backup_path) or parent.resolve(strict=True) != parent:
        raise ValueError(f'fresh output must be a direct child of mounted {parent}')
    if os.path.lexists(root):
        raise ValueError(f'fresh output already exists: {root}')
    return root


def validate(region, out, record, expected=None, *, fresh=False):
    cfg = Config()
    if not REGION_ID.fullmatch(region):
        raise ValueError('invalid region slug')
    if under(record, cfg.forbidden_root) or under(out, cfg.forbidden_root):
        raise ValueError('record or output under forbidden root')
    if fresh:
        fresh_root(out, cfg)
    elif not Path(out).is_dir():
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
    # One combined build per region (AGE-2225): tiles also get the pinned NOAA water, so the fine
    # relief ends at the official shoreline. Every phase carries it, so a resumed chain matches.
    argv.append('--shore-edge')
    # The select spacing check also needs the chosen set, even when stopping before contours.
    if contour_set := getattr(args, 'contour_set', None):
        argv += ['--contour-set', contour_set]
    if reuse := getattr(args, 'reuse_tiles', None):
        argv += ['--reuse-tiles', *reuse]
    # Survey layers run from package on (survey_detail/survey_gap, then inventory). Only these two phases
    # carry --survey, so tiles/contours jobs queued before it keep their receipts; contours does not rebuild.
    survey = getattr(args, 'survey', 'none')
    if phase in ('package', 'envelope') and survey != 'none':
        argv += ['--survey', survey]
    if phase == 'envelope' and args.node:
        argv += ['--node', args.node]
    if phase == 'envelope' and args.shots_camera:
        argv += ['--shots-camera', *args.shots_camera]
    if phase == 'envelope' and args.qa_support:
        argv += ['--qa-support', args.qa_support]
    argv = [str(value) for value in argv]
    job = {'owner': 'AGE-2115', 'cwd': str(ROOT), 'argv': argv}
    # A full metre build can take hours. Preserve the legacy trial's job shape
    # without taking the queue's <= 60 minute preview slot for a metre build.
    if phase == 'tiles' and not contour_set:
        job['short'] = {'est_min': 60, 'kind': 'trial'}
    return job


def out_of(argv):
    """The --out value of a queue job's argv, or None when it names none."""
    if isinstance(argv, list) and '--out' in argv[:-1]:
        return argv[argv.index('--out') + 1]
    return None


def advance(jobs, region, queue=None, prior_cwds=(), *, fresh=False, retry_receipt=None):
    """Queue the next phase. A finished phase's receipt may name one of ``prior_cwds`` (earlier producer
    checkouts of the same chain) instead of this checkout; its argv, owner and rc must still match exactly.
    Stage receipts bind each stage's code digest, not the commit, so the runner reuses unchanged stages."""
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
        retry = None
        for phase, job in zip(PHASES, jobs):
            stem = f'{prefix}-{phase}.'
            results = []
            for directory in (queue / 'done', queue / 'failed'):
                for path in directory.glob(stem + '*.json'):
                    match = re.fullmatch(re.escape(stem) + r'(\d{8}T\d{6})(?:-(\d+))?\.json', path.name)
                    if not match:
                        raise ValueError(f'unrecognized {phase} receipt: {path.name}')
                    # A receipt naming another --out belongs to another output root's chain (a fresh OUT
                    # restarts the region); it is kept but never read as this chain's result.
                    other = out_of(json.loads(path.read_text()).get('argv'))
                    if other is not None and out_of(job['argv']) not in (None, other):
                        continue
                    results.append(((match[1], int(match[2] or 0)), directory.name, path))
            if results:
                _, state, path = max(results)
                result = json.loads(path.read_text())
                if fresh:
                    raise ValueError(f'fresh output already has a receipt: {path.name}')
                if state == 'failed' and path.name != retry_receipt:
                    raise ValueError(f'{phase} failed: {path.name}')
                if (result.get('argv') != job['argv']
                        or result.get('cwd') not in (job['cwd'], *prior_cwds)
                        or result.get('owner') != job['owner']):
                    raise ValueError(f'{phase} receipt does not match requested job: {path.name}')
                rc = result.get('rc')
                if state == 'failed':
                    if rc != 'lost' and (type(rc) is not int or rc not in (-15, -9, 1, 3)):
                        raise ValueError(f'{phase} failure is not retryable: {path.name}')
                    # Only re-submit the failed phase. The driver still holds on
                    # the stage attempt limit, a changed input or any guard.
                    retry = phase
                    completed.append(False)
                    continue
                if type(rc) is not int or rc != 0:
                    raise ValueError(f'{phase} receipt does not match requested job: {path.name}')
                completed.append(True)
            else:
                completed.append(False)
        if retry_receipt is not None and (not retry or PHASES[completed.index(False)] != retry):
            raise ValueError('retry receipt must name the current failed phase')
        if all(completed):
            return 'DONE'
        index = completed.index(False)
        if any(completed[index + 1:]):
            raise ValueError('out-of-order queue receipts')
        phase, job = PHASES[index], jobs[index]
        if not index and not fresh and not retry and '--reuse-tiles' in job['argv']:
            raise ValueError('start tile reuse with --fresh in a separate output root')
        if fresh:
            cfg = Config()
            root = fresh_root(out_of(job['argv']), cfg)
            root_bytes, root_source = rr.root_floor(cfg)  # the same host floor run_region and mapgate use
            if cfg.free_bytes(cfg.root_path) < root_bytes or cfg.free_bytes(cfg.backup_path) < cfg.backup_floor:
                raise ValueError(f'disk floor prevents creating a fresh output (root floor {root_bytes // rr.GB} GB, '
                                 f'{root_source}; backup floor {cfg.backup_floor // rr.GB} GB)')
            root.mkdir()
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
    start = p.add_mutually_exclusive_group()
    start.add_argument('--fresh', action='store_true',
                       help='create a new OUT under the mounted seafloor-data-2 when queueing tiles, once only')
    start.add_argument('--retry-receipt', metavar='BASENAME',
                       help='after resolving an interruption or failure, retry only that exact failed queue receipt')
    p.add_argument('--inputs', required=True)
    rr.add_tile_reuse(p)
    p.add_argument('--contour-set', choices=('m-v1',),
                   help='request metre contours on every phase, including the first spacing check. '
                        'Keep this choice unchanged when advancing the same OUT.')
    p.add_argument('--node', default=str(DEFAULT_NODE), help='Node executable for envelope shots')
    p.add_argument('--shots-camera', nargs=2, metavar=('LON', 'LAT'))
    p.add_argument('--exclude-source', action='append', default=[], metavar='REGISTRY_ID',
                   help='exclude this source in select (every phase); name each source the served build excluded')
    p.add_argument('--keep-source', action='append', default=[], metavar='REGISTRY_ID',
                   help='include a source the served build excluded, on purpose')
    p.add_argument('--served-out', metavar='OUT_ROOT',
                   help=f'output root holding the served build\'s stage receipts (default {SERVED_OUT})')
    p.add_argument('--survey', choices=tuple(rr.SURVEY_SKIPS),
                   help='survey layers for package/envelope (default: the ones the served pointer carries, so a '
                   'rebuild never drops them silently, without the gap companion once this OUT\'s zone detail has '
                   'no unsurveyed area for it; name another value on purpose)')
    p.add_argument('--prior-cwd', action='append', default=[], metavar='DIR',
                   help='an earlier producer checkout whose finished phase receipts this chain resumes from '
                        '(argv, owner and rc must still match); new jobs use this checkout')
    p.add_argument('--dry-run', action='store_true')
    a = p.parse_args(argv)
    out, record = (os.path.abspath(os.path.expanduser(v)) for v in (a.out, a.inputs))
    try:
        if not all(os.path.isabs(d) for d in a.prior_cwd):
            raise ValueError('--prior-cwd must be an absolute path')
        _, args = validate(a.region, out, record, fresh=a.fresh)
        args.node, args.shots_camera = a.node, a.shots_camera
        args.contour_set = a.contour_set
        args.reuse_tiles = a.reuse_tiles
        args.shore_edge = True  # job_for always requests the pinned shoreline
        rr.validate_tile_reuse(Config(), args, Path(out))
        args.exclude_source = excludes_for(a.region, a.exclude_source, a.keep_source, a.served_out)
        args.survey = a.survey or default_survey(a.region, out)
        jobs = [job_for(a.region, out, args, phase) for phase in PHASES]
        # The envelope phase runs shots in this checkout. A fresh worktree has no node_modules, so refuse now
        # rather than after tiles, contours and package (AGE-2585 e70a9ce2, Crescent City envelope rc 3).
        if problem := rr.shots_runtime_problem(Config()):
            raise ValueError(problem)
        if a.dry_run:
            print(json.dumps(jobs, indent=1, sort_keys=True))
            print('runner stages: ' + ' -> '.join(stage if not attest else f'status:{attest}'
                  for stage, attest in steps_through('envelope', stage_extras(args, Path(out)))))
            print('runner invocations: tiles -> contours -> package -> envelope (native queue jobs)')
            if not a.fresh:
                # Which stages the queued chain will rerun, from OUT's receipts and this checkout's code and
                # repository inputs (a registry change reruns select, mosaic and tiles even for a later phase).
                rr.show_rebuild_plan(Config(), Path(out), a.region, stage_extras(args, Path(out)))
            print('Prepared normalized sources and reviewed spacing required; no handoff or release.')
        else:
            if rr.terrain_only(a.region):
                raise ValueError('terrain-only package does not bind the contour output')
            print(advance(jobs, a.region, prior_cwds=tuple(a.prior_cwd), fresh=a.fresh,
                          retry_receipt=a.retry_receipt))
        return 0
    except (OSError, ValueError, TypeError, AttributeError) as exc:
        print(f'region_fine: refused: {exc}', file=sys.stderr)
        return 3


if __name__ == '__main__':
    sys.exit(main())
