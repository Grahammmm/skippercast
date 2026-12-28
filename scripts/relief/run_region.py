#!/usr/bin/env python3
"""Guarded per-region runner for the relief pipeline (DATA-LIVE-6; E2E-PIPELINE §1-§3).

    run_region.py <region> --out <OUT> --through <stage> [--norm <NORM>]
                  [--scope public] [--region-config FILE] [--provenance FILE]
                  [--census FILE --census-sha256 HEX]
                  [--coarse TIF --water GEOJSON --coarse-source ID [--coarse-date D]]
                  [--basemap PMTILES] [--qa-support TIF] [--qa-fine-proof ZOOM TIF ...]
                  [--shots-camera LON LAT] [--shore-edge]
    run_region.py <region> --out <OUT> --through <stage> --inputs FILE
    run_region.py <region> [--out <OUT>] --dry-run  # preview the full chain without stage inputs

Runs ``region.py <stage> --region <region> --out <OUT>`` through the requested stage::

    select mosaic tiles zone survey_detail survey_gap digests inventory contours nearshore_vectors
    package shots qa envelope

The survey stages (public only) are opt-in. They derive the Chart's survey-confidence detail and its
no-survey gap companion from the zone output; inventory lists their pairs as release layers and
package takes them as upstream. ``--survey detail-and-gap`` runs both (Morro Bay); ``--survey
detail`` runs survey_detail only (a region whose detail has no unsurveyed area, e.g. Big Sur); the
default ``--survey none`` skips both and packages relief without survey layers, as before.

With --census, census-bind runs before select. Normalize separately, per source. Select reads
the resulting cache and the source-label file given by --provenance (without it, select falls
back to $SC_RELIEF_PROVENANCE, else PROVENANCE-LABELS.json in the working directory; an --inputs
record can SHA-256 pin it). The run holds right after select while select skipped a BlueTopo original
that reaches the region for want of a normalized twin in that cache. Zone fills omitted coarse and water paths from done stage receipts;
when using stage coarse it defaults the source ID to the family in the receipted coarse.json.
``--shore-edge`` (needs --water) also passes that NOAA ocean GeoJSON to tiles, so the relief ends at
the official shoreline with an anti-aliased edge and z14-15 native gaps show the mosaic overview
(AGE-2225); without it tiles runs exactly as before.
Package reads the inventory and its public producer receipts, including the unscoped contours receipt
for style provenance, except for a terrain-only region (the trusted relief pointer): it
publishes no contours, so its package omits that upstream and its release style pins no contours.
Contour files remain QA evidence, not release layers. A held
contours stage stops the chain before package. Shots needs a local basemap and performs receipt-bound MB-08
capture. The runner checks ``region.py status --json`` after package and shots: QA uses
the exact package release hash and the shots stage's own generation, while the envelope
uses the package generation. No caller-supplied manifest, evidence path for shots, or
release identity can replace these handoffs.
``--shots-camera LON LAT`` selects a fixed WGS84 camera for capture instead of the default (the
region.json harbor when it lies inside the release bounds, else the release centre). The shots stage
still checks it against release bounds and records it in its receipt.
After a successful envelope stage, the runner prints that region's read-only R8 packet.
A NOT READY packet exits 1 without changing the written envelope.

--inputs loads a sc-run-inputs/1 JSON record for the positional region. Listed files are
SHA-256 checked as a group before any stage, even if the chain stops early. Paths use the
same working-directory and ~ rules as flags. Use flags only for values not set by the record
(null metadata does not set an option). Dry runs report the record digest and each file verdict.

Each stage normally runs under ``nice -n 19 ionice -c3``. A native fine job admitted overnight by
the host queue keeps idle I/O but inherits normal CPU priority and that admission's CPU limit
(at most 40%) until 07:00 Pacific. The run stops at the first stage
that exits non-zero, names that stage and its code, and exits with the same code (a code
outside 1-255 becomes 1). Exit code 2 from ``region.py`` (unknown stage: its module is not on
main yet) is reported as "not available" and stops the run there.

Before every stage (and so before the first) the run is refused, exit 3, while any of these hold:

* a stop file exists in ``~/agent-work/modes``: ``LOCAL-STOP`` or ``UNITFEED-STOP``, or
  its absence cannot be established;
* CPU pressure (``some avg60`` in ``/proc/pressure/cpu``) is 25% or more, or unavailable;
* free space is under the root floor on ``/`` or under 400 GB on ``/mnt/agentorange-backup``
  (a backup path that is not a mounted filesystem counts as under the floor, whatever the
  free space of the directory's parent filesystem is). The root floor is the host delivery policy's
  ``host_gates.root_free_at_least_gb`` in ``~/agent-work/tools/policy/policy.yaml`` (the floor mapgate
  admits on, so a temporary policy change reaches running builds too) when the shared loader next to
  it (``policy.py`` ``load_policy``, as mapgate loads it) accepts the policy, its CPU gate is valid and
  the floor is a whole number of at least 200 GB; otherwise (absent, no loader, rejected, out of range)
  250 GB;
* ``--out`` or the effective normalized cache (``--norm``, else ``$SC_RELIEF_NORM`` even when
  empty, i.e. the working directory, else the built-in default) is, or resolves to, a path under
  ``/mnt/privatevault``;
* the open-file limit cannot reach 4096: mosaic holds many source rasters open at once, and a
  systemd user unit starts with a soft limit of 1024, so mosaic failed 'Too many open files'. Before the
  first stage a real run raises its soft limit to 4096 when the hard limit allows; every stage
  inherits it. A hard limit under 4096, or a limit that cannot be read or raised, refuses the run.

After the first stage of a run, CPU pressure alone does not end the run: when a readable pressure
of 25% or more is the only refusal, the run waits (no stage starts) and re-checks every 60 s for
up to 3 hours, then refuses as above. The other map jobs on the box make that pressure, so ending
the run put a finished-through-package chain in the failed queue until someone re-queued it. Its
own stop file still ends a waiting run (exit 6).

A run that holds the region lock can also be stopped by its own stop file, so a lane can end a
superseded build without stopping its unit. The run prints the path when it starts and records
it as ``stop_file`` in its run log: ``<slot dir>/stop-<region>-<run log stem>``. When that entry
exists (or cannot be checked) before a stage, the run ends there with outcome ``stopped``, exit 6,
reason "stopped by stop file before <stage>", and releases its lock and slot. A stage already
running finishes first. A later run has a new name, so the file never needs removing.

Before the first stage, the run is refused with exit 5 when this region already has a run
(an exclusive lock on ``OUT/<region>/.run_region.lock``, released by the kernel if the
process dies) or when the box already has three runs (the host's limit of three heavy map
jobs; two left a third region waiting on an idle box). The box-wide cap is enforced atomically:
a run must hold one of three advisory slot locks (``/tmp/run_region-slots-<uid>/slot-N``, also
released by the kernel), so two simultaneous starts cannot both take the last slot. The slot is
held throughout the chain, and the supplemental ``/proc`` scan for other ``run_region.py``
processes (``python3 -u run_region.py`` included) is repeated before every stage.
When the cap state cannot be established (``/proc`` unreadable, slot directory not safely
ours) the run is refused, exit 3.

Every run that takes the region lock writes a run log ``OUT/<region>/runs/<UTC stamp>-p<pid>.json``
(schema ``sc-run-log/1``): one row per step with its exit code, state and seconds, and the run's
outcome (``complete``, ``stopped``, ``refused``, ``interrupted``; ``running`` while it runs). It is
rewritten atomically after every step, so a killed run leaves the steps it finished. A step's
state comes from its exit code: 0 ``ok``, 1 ``failed``, 2 ``not available``, 3 ``blocked``,
4 ``held``, 5 ``busy`` (any other code ``failed``). The log is written only inside a real
``OUT/<region>/runs`` directory (never through a symlink), via an exclusively created temporary
file in that directory. The run ends by printing the log as a step / state / seconds table.

Re-running resumes. A stage whose receipt is done is a no-op (``skippercast.relief.receipts``), so
after a failure the same command passes the finished stages and rebuilds from the first stage
that has work. An exit-0 step whose receipt shows no new attempt (the same generation, attempt and
start as one the receipt already held before the step) is logged ``unchanged``, not ``ok``. A run
whose every stage is unchanged completes with "nothing to do". A step without a readable receipt
of that kind stays ``ok``.

``--dry-run`` prints the chain and the state of every guard. With an output root it also
previews the region's rebuild plan from its receipts and this run's own upstream links (a stage
whose link set changes, such as inventory with a new ``--survey`` or a terrain-only package
without contours, rebuilds). It runs nothing and creates no file or
directory. Nothing here downloads, uploads, pushes or publishes, and this script writes
only the lock file and the run logs inside ``OUT/<region>/`` and the three slot files. The stages
themselves keep their own receipts. A run log that cannot be written is reported on stderr and does
not stop the chain.

Exit codes: 0 chain complete (or dry run), 2 usage error or stage not available, 3 a guard
or input check refused, 4 held right after select because select skipped census rows whose path
crosses a symlink, or BlueTopo originals with no normalized twin, or because selected originals lack the reviewed
grid spacing their ft-v3 contours need (``original_spacing.py`` names them and pins them), 5 region
already running or three runs already on the box (3 when
that cannot be established), 6 stopped by this run's own stop file, anything else is the code of
the stage that failed.
"""
import argparse
from dataclasses import dataclass, field
from datetime import datetime, timezone
import errno
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import resource
import shutil
import stat
import subprocess
import sys
import time
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

if __package__:
    from .morro_stage_preview import terrain_only
else:  # run as a command: its sibling import must not leave bytecode in a cold checkout
    sys.dont_write_bytecode = True
    from morro_stage_preview import terrain_only

DEFAULT_NORM = '/mnt/agentorange-backup/seafloor-relief-cache/_norm'  # select's --cache default
SURVEY_STAGES = ('survey_detail', 'survey_gap')
SCOPED_STAGES = ('mosaic', 'tiles', 'zone', *SURVEY_STAGES, 'nearshore_vectors')
STAGES = ('select', 'mosaic', 'tiles', 'zone', *SURVEY_STAGES, 'digests', 'inventory', 'contours',
          'nearshore_vectors', 'package', 'shots', 'qa', 'envelope')
# --survey choice -> the survey stages it skips; inventory and package take the rest.
SURVEY_SKIPS = {'detail-and-gap': (), 'detail': ('survey_gap',), 'none': SURVEY_STAGES}
SKIP = 'skip'  # stage_extras key: stages left out of this run's chain (never a stage name)
ZONE_STAGE_INPUTS = {'--coarse': 'coarse', '--water': 'water', '--coarse-source': 'coarse'}
REGION_ID = re.compile(r'[a-z0-9][a-z0-9-]{0,63}')  # the same rule as skippercast.relief.receipts
HEX64 = re.compile(r'[0-9a-f]{64}')
LOCK_NAME = '.run_region.lock'
RUNS_DIR = 'runs'
RUN_LOG_SCHEMA = 'sc-run-log/1'
EXIT_STATES = {1: 'failed', 2: 'not available', 3: 'blocked', 4: 'held', 5: 'busy'}
# file-valued options: the guard and the stage see the same spelling
PATH_OPTIONS = ('region_config', 'provenance', 'coarse', 'water', 'basemap', 'qa_support', 'census', 'survey_seams', 'node')
RECORD_FILES = frozenset(PATH_OPTIONS) - {'region_config', 'survey_seams', 'node'}
RECORD_METADATA = ('coarse_source', 'coarse_date', 'norm')
GB = 10 ** 9
ROOT_FLOOR_MIN_GB = 200  # a host policy root floor under this is ignored (built-in floor applies)
HOST_POLICY = Path.home() / 'agent-work' / 'tools' / 'policy' / 'policy.yaml'  # loaded by policy.py next to it, as mapgate does
STOP_FILE_NAMES = ('LOCAL-STOP', 'UNITFEED-STOP')

EXIT_USAGE = 2  # also: region.py reports an unknown stage with 2
EXIT_REFUSED = 3
EXIT_HELD = 4  # held after select: rows skipped (symlink, BlueTopo with no twin) or contours withheld
EXIT_RUNNING = 5
EXIT_STOPPED = 6  # this run's own stop file: distinct from 3/5, which waiters retry


def cpu_some_avg60(proc_root):
    """Read the kernel's 60-second CPU pressure percentage, not the load average."""
    for line in (Path(proc_root) / 'pressure' / 'cpu').read_text(encoding='ascii').splitlines():
        row = line.split()
        if row and row[0] == 'some':
            values = [sample.removeprefix('avg60=') for sample in row[1:] if sample.startswith('avg60=')]
            if len(values) == 1:
                value = float(values[0])
                if 0 <= value <= 100:
                    return value
            break
    raise ValueError('missing or invalid some avg60')


def _default_free_bytes(path):
    return shutil.disk_usage(path).free


def root_floor(cfg):
    """``(bytes, source)``: the host delivery policy's ``host_gates.root_free_at_least_gb`` (decimal GB,
    the floor mapgate admits on) when it is a whole number from ROOT_FLOOR_MIN_GB up, else ``cfg.root_floor``.
    One host floor: a temporary policy change (e.g. 250 -> 225 GB, restored by its own job) reaches running
    and new builds alike instead of mapgate starting a run this guard then refuses.
    The policy is accepted only through the shared delivery-policy loader that mapgate uses (``policy.py``
    ``load_policy`` next to the policy file: version, required sections, duplicate keys, limits) plus mapgate's
    own host_gates checks, so a policy mapgate HOLDs on can never lower this floor; a missing loader, any
    loader rejection or an invalid gate keeps the built-in floor (fail closed)."""
    path = cfg.host_policy
    if path is None or not os.path.lexists(path):
        return cfg.root_floor, 'built-in'
    try:
        source = Path(path).resolve(strict=True).parent / 'policy.py'
        spec = importlib.util.spec_from_file_location('_sc_host_delivery_policy', source)
        if spec is None or spec.loader is None or not source.is_file():
            raise ImportError('shared policy loader policy.py not found next to the policy')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        gates = module.load_policy(Path(path))['host_gates']
        cpu, value = gates['mapgate_cpu_below_percent'], gates['root_free_at_least_gb']
        if type(cpu) is not int or not 0 < cpu <= 100:
            raise ValueError('invalid host_gates CPU percentage')
    except Exception as exc:  # the loader raises its own PolicyError (a ValueError) or anything a bad file causes
        why = ' '.join(str(exc).split())[:120]
        return cfg.root_floor, f'built-in; host policy not accepted: {type(exc).__name__}: {why}'
    if isinstance(value, bool) or not isinstance(value, int) or value < ROOT_FLOOR_MIN_GB:
        return cfg.root_floor, f'built-in; host policy value {value!r} ignored (whole GB >= {ROOT_FLOOR_MIN_GB} only)'
    return value * GB, 'host policy'


def _get_open_files():
    return resource.getrlimit(resource.RLIMIT_NOFILE)


def _set_open_files(limits):
    resource.setrlimit(resource.RLIMIT_NOFILE, limits)


def unpinned_spacing(cfg, out, region, contour_set=None):
    """After select: why the run must stop because some selected originals would draw no contours, or None.

    ft-v3 contours silently withhold a tile whose per-original reviewed grid spacing is missing from the
    producer's catalog; finding that after a multi-hour tiles stage wastes the run. The check lives in
    the producer checkout's original_spacing.py; a checkout without it is not checked.
    """
    script = Path(cfg.region_py).with_name('original_spacing.py')
    if not script.is_file():
        return None
    try:
        spec = importlib.util.spec_from_file_location('_sc_original_spacing', script)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        result = module.withheld(out, region, Path(cfg.region_py).resolve().parents[2] / 'catalog' / 'sources.json',
                                 metre=contour_set == 'm-v1')
    except (OSError, ValueError, LookupError, TypeError, ImportError) as exc:
        return f'cannot check the selected originals\' reviewed grid spacing: {exc!r}'
    if result is None or not result[0]:
        return None
    first = module.summary(region, result)[0]
    return (f'{first}. Pin them first: {module.pin_command(cfg.python, script, region, out)}, '
            'then merge that data PR and rerun (select is reused)')


def selected_set(extra):
    """{'contour_set': name} when the run selects a contour set (--contour-set), else {} (ft-v3 default)."""
    argv = extra.get('contours') or []
    return {'contour_set': argv[1]} if argv[:1] == ['--set'] and len(argv) > 1 else {}


SYMLINK_SKIP = 'symlink input refused'  # select.local_path's reason for a census path that crosses a symlink
# Printed in the hold below. The script is not executable (mode 100644), so the command names the interpreter;
# census_realpaths.py is stdlib-only, so any python3 runs it.
CENSUS_REALPATHS_COMMAND = f'python3 {Path(__file__).resolve().with_name("census_realpaths.py")}'


def symlinked_census_rows(out, region):
    """After select: why the run must stop because select skipped census rows behind a symlink, or None.

    select refuses any input path that crosses a symlink, records the row as skipped and carries on, so
    the region builds without that source and nothing fails (Fort Bragg and Point Arena-Bodega lost
    their CoNED 9181 tiles when seafloor-data-1 became a symlink).
    """
    path = Path(out) / region / 'select' / 'selection.json'
    try:
        files = json.loads(path.read_bytes()).get('files', [])
    except FileNotFoundError:
        return None
    except (OSError, ValueError, AttributeError) as exc:
        return f'cannot read {path} to check for census rows behind a symlink: {exc!r}'
    rows = [row for row in files if isinstance(row, dict) and row.get('reason') == SYMLINK_SKIP]
    if not rows:
        return None
    counts = {}
    for row in rows:
        source = row.get('source_id') or '(no source id)'
        counts[source] = counts.get(source, 0) + 1
    named = ', '.join(f'{source} {count}' for source, count in sorted(counts.items()))
    return (f'{region}: select skipped {len(rows)} census rows because their path crosses a symlink '
            f'({named}; first {rows[0].get("path")}). Rebind the census with each such path resolved to the '
            f'real file (same size and SHA-256): {CENSUS_REALPATHS_COMMAND} --census CENSUS --to NEW, '
            'then rerun with the --census/--census-sha256 it prints')


# select's reasons for a BlueTopo original it can only read through a normalized twin (the original has three bands).
NO_TWIN_SKIPS = ('not an admissible single-band projected metre elevation grid', 'no_admissible_normalized_twin')


def census_paths_outside(cfg, out, region, region_config=None):
    """Census paths whose footprint does not reach the region's box (select's own --region-config or default).

    select rejects a raw three-band original before it looks at where it lies, so its reason cannot say this.
    A box or footprint that cannot be read proves nothing: such a row is not listed, so it still holds.
    """
    config = region_config or Path(cfg.region_py).resolve().parents[2] / 'regions' / region / 'region.json'
    try:
        west, south, east, north = json.loads(Path(config).read_bytes())['bounds']
        outside = set()
        for row in json.loads((Path(out) / region / 'census.json').read_bytes())['files']:
            box = row.get('bounds_wgs84')
            if box and (box[2] <= west or box[0] >= east or box[3] <= south or box[1] >= north):
                outside.add(row['path'])
    except (OSError, ValueError, TypeError, LookupError, AttributeError):
        return set()
    return outside


def unnormalized_bluetopo(cfg, out, region, norm, select_argv=()):
    """After select: why the run must stop because select skipped BlueTopo originals with no twin, or None.

    select records such a row as skipped and carries on, so the region builds without BlueTopo and nothing
    fails (Channel Islands North and Point Reyes-Pigeon Point built that way with the tiles on disk).
    """
    path = Path(out) / region / 'select' / 'selection.json'
    try:
        files = json.loads(path.read_bytes()).get('files', [])
    except FileNotFoundError:
        return None
    except (OSError, ValueError, AttributeError) as exc:
        return f'cannot read {path} to check for BlueTopo originals without a normalized twin: {exc!r}'
    rows = [row for row in files if isinstance(row, dict) and row.get('source_id') == 'noaa-bluetopo'
            and row.get('reason') in NO_TWIN_SKIPS]
    if rows:
        argv = list(select_argv)
        config = argv[argv.index('--region-config') + 1] if '--region-config' in argv[:-1] else None
        outside = census_paths_outside(cfg, out, region, config)
        rows = [row for row in rows if row.get('path') not in outside]
    if not rows:
        return None
    return (f'{region}: select skipped {len(rows)} BlueTopo originals that have no normalized twin in {norm} '
            f'(first {rows[0].get("path")}). Normalize each one into that cache: {cfg.python} {cfg.region_py} '
            f'normalize --source PATH --family nbs_bluetopo --region {region} --out {out} --cache {norm}; '
            'or name a cache that already holds them with --norm. Then rerun')


@dataclass
class Config:
    """Every host-dependent value, so a test can point it at a temporary directory."""
    region_py: Path = Path(__file__).resolve().with_name('region.py')
    stop_files: tuple = tuple(Path.home() / 'agent-work' / 'modes' / name for name in STOP_FILE_NAMES)
    cpu_pressure_max: float = 25.0
    pressure_wait_s: float = 3 * 3600.0  # after the first stage: wait this long for pressure alone to clear
    pressure_poll_s: float = 60.0
    sleep: object = field(default=time.sleep)
    root_path: str = '/'
    root_floor: int = 250 * GB  # used when host_policy is absent, unreadable or out of range (root_floor())
    host_policy: object = HOST_POLICY  # None: built-in root_floor only
    backup_path: str = '/mnt/agentorange-backup'
    backup_floor: int = 400 * GB
    forbidden_root: str = '/mnt/privatevault'
    basemap_roots: tuple = (Path.home(), Path('/mnt/agentorange-backup'))
    max_runs: int = 7  # run_region.py processes on the box, this one included (host map-job limit, 7 since 2026-12-09)
    slot_dir: Path = Path('/tmp') / f'run_region-slots-{os.getuid()}'  # box-wide: never TMPDIR
    proc_root: str = '/proc'
    is_mount: object = field(default=os.path.ismount)
    prefix: tuple = ('nice', '-n', '19', 'ionice', '-c3')
    python: str = sys.executable
    free_bytes: object = field(default=_default_free_bytes)
    open_files_min: int = 4096  # soft RLIMIT_NOFILE a run needs (mosaic); systemd user units start at 1024
    get_open_files: object = field(default=_get_open_files)
    set_open_files: object = field(default=_set_open_files)
    pid: int = field(default_factory=os.getpid)
    r8_packet_py: Path = Path(__file__).resolve().with_name('r8_packet.py')
    clock: object = field(default=lambda: datetime.now(timezone.utc))
    spacing_check: object = field(default=unpinned_spacing)
    node_modules: Path = Path(__file__).resolve().parents[2] / 'node_modules'  # this checkout's, as shots resolves it
    browsers_path: str = field(default_factory=lambda: os.environ.get('PLAYWRIGHT_BROWSERS_PATH', ''))
    fine_night: tuple | None = None  # (CPU pressure threshold, exclusive end epoch) from the local queue only


def fine_admission(cfg, work, parent, argv):
    """Honor only a live local_queue exec's matching running record. There is no runner flag or
    environment override for the exception. Old queues, wrappers and ambiguous launches stay ordinary."""
    try:
        cmd = (Path(cfg.proc_root) / str(parent) / 'cmdline').read_bytes().rstrip(b'\0').decode().split('\0')
        if (len(cmd) != 9 or cmd[1:4] != ['-B', str(work / 'bin/local_queue.py'), 'exec']
                or cmd[5] != '--fine-night' or not re.fullmatch('[0-9a-f]{64}', cmd[6])):
            return None
        receipt = Path(cmd[4])
        if (receipt.parent != work / 'local-queue/running' or receipt.is_symlink()
                or len(argv) < 8 or argv[:2] != [str(work / 'tools/venv-pr816/bin/python'), 'scripts/relief/run_region.py']
                or not REGION_ID.fullmatch(argv[2]) or argv[3] != '--out' or not Path(argv[4]).name.startswith('fine-')
                or argv[5] != '--through' or argv[6] not in ('tiles', 'contours', 'package', 'envelope')
                or '--shore-edge' not in argv
                or not re.fullmatch(rf'age2585-fine-{argv[2]}-{argv[6]}\.\d{{8}}T\d{{6}}(?:-\d+)?\.json', receipt.name)):
            return None
        job = json.loads(receipt.read_text(encoding='utf-8'))
        cpu, until = int(cmd[7]), int(cmd[8])
        if (isinstance(job, dict) and job.get('owner') == 'AGE-2115' and job.get('pid') == parent
                and job.get('cwd') == os.getcwd() and job.get('argv') == argv
                and job.get('fine_night') == {'cpu_below': cpu, 'until': until} and 25 < cpu <= 40):
            return cpu, until
    except (OSError, ValueError):
        pass
    return None


def night_active(cfg):
    """Recheck at every pressure poll and child launch. An admission cannot carry into another night."""
    if cfg.fine_night is None:
        return False
    try:
        now = cfg.clock().astimezone(ZoneInfo('America/Los_Angeles'))
        remaining = cfg.fine_night[1] - now.timestamp()
        return (now.hour >= 20 or now.hour < 7) and 0 < remaining <= 12 * 3600  # fall DST transition
    except (OSError, ValueError, ZoneInfoNotFoundError):
        return False


def stage_prefix(cfg):
    return ('ionice', '-c3') if night_active(cfg) else cfg.prefix


SHOTS_PACKAGES = ('@playwright/test', 'esbuild')  # what scripts/relief/qa_shots.mjs imports itself


def shots_browser_problem(cfg):
    """Why the headless Chromium that qa_shots.mjs launches is not there, or None.

    Its revision is the one the checkout's installed playwright-core pins, so a package update needs a new
    download even when an older browser is present.
    """
    test = (cfg.node_modules / '@playwright/test').resolve()
    core = (test.parents[1] / 'playwright').resolve().parent / 'playwright-core'  # pnpm and flat layouts
    try:
        rows = json.loads((core / 'browsers.json').read_text(encoding='utf-8'))['browsers']
        revision = next(row['revision'] for row in rows if row['name'] == 'chromium-headless-shell')
    except (OSError, ValueError, KeyError, TypeError, StopIteration):
        return f'shots-runtime: cannot read the Chromium revision from {core / "browsers.json"}'
    chosen = cfg.browsers_path
    cache = Path(os.environ.get('XDG_CACHE_HOME') or Path.home() / '.cache') / 'ms-playwright'
    browsers = core / '.local-browsers' if chosen == '0' else Path(chosen) if chosen else cache
    if (browsers / f'chromium_headless_shell-{revision}' / 'INSTALLATION_COMPLETE').is_file():
        return None
    return (f'shots-runtime: the headless Chromium revision {revision} is not installed in {browsers}; run '
            f"'{cfg.node_modules / '.bin/playwright'} install chromium', then rerun")


def shots_runtime_problem(cfg, browser=True):
    """Why this checkout cannot run the shots stage, or None; browser=False judges only the node packages.

    A fresh producer worktree has no node_modules, and an older one can lack a package added since or
    still hold the version before an update. Without this check a run spends hours in tiles and contours
    and only then fails at shots, or screenshots the map with other libraries than the site ships.
    qa_shots.mjs bundles web/map, so every runtime dependency of the checkout's package.json is needed.
    An exact version pin must be the installed version; a range is only checked for presence.
    """
    manifest = cfg.node_modules.parent / 'package.json'
    try:
        declared = json.loads(manifest.read_text(encoding='utf-8'))
    except FileNotFoundError:
        declared = {}
    except (OSError, ValueError) as exc:
        return f'shots-runtime: {manifest} cannot be read: {exc}'
    if not isinstance(declared, dict):
        return f'shots-runtime: {manifest} cannot be read: not a JSON object'
    development, runtime = (declared.get(key, {}) for key in ('devDependencies', 'dependencies'))
    if not all(isinstance(table, dict) and all(isinstance(pin, str) for pin in table.values())
               for table in (development, runtime)):
        return f'shots-runtime: {manifest} cannot be read: a dependency list is not names to version strings'
    pins = {**development, **runtime}
    missing, other = [], []
    for name in dict.fromkeys((*SHOTS_PACKAGES, *sorted(runtime))):
        try:
            installed = json.loads((cfg.node_modules / name / 'package.json').read_text(encoding='utf-8'))
        except (OSError, ValueError):
            missing.append(name)
            continue
        if not isinstance(installed, dict):
            other.append(f'a damaged package.json for {name}')
            continue
        pin = pins.get(name, '')
        if re.fullmatch(r'\d+\.\d+\.\d+([-+][\w.+-]+)?', pin) and installed.get('version') != pin:
            other.append(f'{name} {installed.get("version")} where package.json pins {pin}')
    wrong = ([f'no {", ".join(missing)}'] if missing else []) + other
    if not wrong:
        return shots_browser_problem(cfg) if browser else None
    return (f'shots-runtime: {cfg.node_modules} has {"; ".join(wrong)} (a fresh worktree does not inherit '
            "the main clone's packages); link a matching-lock donor's with "
            f"'{PROVISION_COMMAND} --donor <checkout>', then rerun")


# Printed in the refusal above. The script is not executable (mode 100644), so the command names the interpreter;
# provision_shots.py imports only this module, which is stdlib-only, so any python3 runs it.
PROVISION_COMMAND = f'python3 {Path(__file__).resolve().with_name("provision_shots.py")}'


def effective_norm(option, environ=None):
    """The normalised-cache root select will really read, resolved once.

    Mirrors select's own ``--cache`` rule: the option
    if given, else ``$SC_RELIEF_NORM`` whenever it is *set* (an empty value is kept, and resolves
    to the working directory, exactly as select would have it), else ``DEFAULT_NORM``. The
    result is absolute; the guard checks this path and it is passed to select as ``--cache``.
    """
    environ = os.environ if environ is None else environ
    value = option if option is not None else environ.get('SC_RELIEF_NORM', DEFAULT_NORM)
    return Path(os.path.abspath(os.path.expanduser(value)))


def spelled(value):
    """The absolute filesystem spelling of an input path, ``~`` expanded and made absolute against the
    working directory WITHOUT collapsing ``..`` (a ``link/..`` must still be resolved by the OS, so it
    is the same path the guard resolves and the stage opens)."""
    return os.path.join(os.getcwd(), os.path.expanduser(str(value)))


def fine_zoom(parser, zoom):
    """The bare integer zoom (``'16'`` or ``'17'``) qa's ``--fine-proof`` parses with ``int()``; ``z16`` is accepted too."""
    match = re.fullmatch(r'[zZ]?(16|17)', zoom)
    if not match:
        parser.error(f'--qa-fine-proof ZOOM must be 16 or 17 (or z16/z17), not {zoom!r}')
    return match.group(1)


def real(path):
    return Path(os.path.realpath(spelled(path)))


def under(path, root):
    """Whether ``path`` is ``root`` or inside it, before and after resolving symlinks."""
    root = Path(os.path.abspath(root))
    real_root = Path(os.path.realpath(root))
    plain = Path(os.path.abspath(os.path.expanduser(str(path))))
    for candidate in (plain, real(path)):
        for base in (root, real_root):
            if candidate == base or base in candidate.parents:
                return True
    return False


def basemap_allowed(cfg, path):
    roots = [real(p) for p in cfg.basemap_roots]
    paths = (Path(os.path.abspath(path)), real(path))
    return all(any(p.is_relative_to(root) for root in roots) for p in paths)


def unique_object(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError(f'duplicate key {key!r}')
        obj[key] = value
    return obj


def load_inputs(args, parser):
    """Validate the closed record and CLI conflicts before inspecting any listed input."""
    try:
        path = Path(spelled(args.inputs))
        if not path.is_file():
            raise ValueError('not a regular file')
        raw = path.read_bytes()
        doc = json.loads(raw, object_pairs_hook=unique_object)
        if (not isinstance(doc, dict) or doc.keys() != {'schema', 'region', 'inputs', *RECORD_METADATA}
                or doc['schema'] != 'sc-run-inputs/1' or not isinstance(doc['inputs'], dict)):
            raise ValueError('expected a sc-run-inputs/1 object with schema, region, inputs, coarse_source, coarse_date and norm')
        if doc['region'] != args.region:
            raise ValueError(f'region {doc["region"]!r} does not match {args.region!r}')
        pins, options = {}, {}
        for name, entry in doc['inputs'].items():
            if name not in RECORD_FILES:
                raise ValueError(f'unknown input {name!r}')
            if not isinstance(entry, dict) or entry.keys() != {'path', 'sha256'} or not isinstance(entry['path'], str):
                raise ValueError(f'{name}: expected path and sha256')
            digest = entry['sha256']
            if not isinstance(digest, str) or not HEX64.fullmatch(digest.lower()):
                raise ValueError(f'{name}: sha256 must be 64 hexadecimal digits')
            pins[name] = digest.lower()
            options[name] = entry['path']
        if 'census' in pins:
            options['census_sha256'] = pins['census']
        for name in RECORD_METADATA:
            value = doc[name]
            if value is not None:
                if not isinstance(value, str):
                    raise ValueError(f'{name} must be a string or null')
                options[name] = value
        for name in options:
            if getattr(args, name) is not None:
                raise ValueError(f'also supplied --{name.replace("_", "-")} on the command line')
    except (OSError, ValueError, RecursionError) as exc:
        parser.error(f'--inputs {args.inputs}: {exc}')
        raise  # argparse.error exits
    for name, value in options.items():
        setattr(args, name, value)
    return hashlib.sha256(raw).hexdigest(), pins


def input_problem(cfg, name, path, digest):
    # NUL is valid JSON but cannot name a filesystem path; realpath itself raises on it.
    if '\x00' in path:
        return f'{path!r} is missing or not a regular file'
    # Hashing opens the file earlier than a stage would; honor the same read boundaries first.
    if under(path, cfg.forbidden_root):
        return f'{path} is under {cfg.forbidden_root}'
    if name == 'basemap' and not basemap_allowed(cfg, path):
        return f'{path} must be in an allowed read root'
    try:
        if not os.path.isfile(path):
            return f'{path} is missing or not a regular file'
        with open(path, 'rb') as handle:
            actual = hashlib.file_digest(handle, 'sha256').hexdigest()
    except OSError as exc:
        return f'cannot read {path}: {exc.strerror}'
    return None if actual == digest else f'{path} expected sha256 {digest}, got {actual}'


def chain_through(through, skip=()):
    return tuple(stage for stage in STAGES[:STAGES.index(through) + 1] if stage not in skip)


def stage_argv(stage, region, out, extra=None):
    """The arguments region.py gets after the stage name."""
    return ['--region', region, '--out', str(out), *(extra or {}).get(stage, ())]


def stage_command(cfg, stage, region, out, extra=None):
    return [*stage_prefix(cfg), cfg.python, str(cfg.region_py), stage, *stage_argv(stage, region, out, extra)]


def steps_through(through, extra):
    if 'census-bind' in extra:
        yield 'census-bind', None
    for stage in chain_through(through, extra.get(SKIP, ())):
        yield stage, None
        if stage in ('package', 'shots'):
            yield 'status', stage


def add_tile_reuse(parser):
    parser.add_argument('--reuse-tiles', nargs=2, metavar=('SIBLING', 'RECEIPT_SHA256'),
                        help='on a fresh metre chain, bind a completed fine sibling and its tiles.public.json '
                             'SHA-256. Carry the exact pair through all four phases.')


def validate_tile_reuse(cfg, args, out):
    if not getattr(args, 'reuse_tiles', None):
        return
    name, pin = args.reuse_tiles
    if (out.parent != Path(cfg.backup_path) / 'seafloor-data-2' or not cfg.is_mount(cfg.backup_path)
            or not out.name.startswith('fine-') or under(out, cfg.forbidden_root)
            or args.region == 'trinidad-klamath' or args.contour_set != 'm-v1' or not args.shore_edge
            or args.scope != 'public' or not re.fullmatch(r'fine-[a-z0-9][a-z0-9-]{0,179}', name)
            or name == out.name or not re.fullmatch(r'[0-9a-f]{64}', pin) or out.resolve() != out):
        raise ValueError('--reuse-tiles requires a separate fine sibling, receipt SHA-256 and ordinary public '
                         'm-v1 shoreline tiles')
    path = out.parent / name / args.region / 'stages/tiles.public.json'
    if (under(path, cfg.forbidden_root) or path.resolve() != path or not path.is_file()
            or hashlib.sha256(path.read_bytes()).hexdigest() != pin):
        raise ValueError('--reuse-tiles source receipt absent, aliased or changed')


def stage_extras(args, out):
    """Static inputs and preview values; status binds the latter during a real run."""
    root = out / args.region
    mosaic = root / 'mosaic/public'
    extra = {
        'select': ['--cache', str(args.norm)],
        'package': ['--manifest', str(root / 'inventory/manifest.json'),
                    '--upstream', 'tiles:public', '--upstream', 'digests',
                    '--upstream', 'zone:public', '--upstream', 'inventory',
                    # A terrain-only region publishes no contours, so its release must not pin a contour style.
                    *(() if terrain_only(args.region) else ('--upstream', 'contours'))],
        'shots': ['--basemap', args.basemap or '<basemap>'],
        'status': ['--json'],
        'qa': ['--generation', '<generation>', '--release-sha256', '<release-sha256>',
               '--elevation', str(mosaic / 'elevation.tif'), '--contributor', str(mosaic / 'contributor.tif'),
               '--upstream', 'mosaic:public', '--upstream', 'nearshore_vectors:public',
               '--shots', str(root / 'shots/<shots-generation>/shots.json')],
        'envelope': ['--generation', '<generation>'],
    }
    if args.census:
        extra['census-bind'] = ['--from', args.census, '--sha256', args.census_sha256]
    if node := getattr(args, 'node', None):
        extra['shots'] += ['--node', node]
    if camera := getattr(args, 'shots_camera', None):
        lon, lat = camera
        extra['shots'] += ['--lon', str(lon), '--lat', str(lat)]
    for stage in SCOPED_STAGES:
        extra[stage] = ['--scope', args.scope]
    if contour_set := getattr(args, 'contour_set', None):
        extra['contours'] = ['--set', contour_set]
        extra['nearshore_vectors'] += ['--contour-set', contour_set]
    if args.region_config:
        for stage in ('select', *SCOPED_STAGES):
            if stage not in SURVEY_STAGES:  # they read only receipted zone/select outputs
                extra[stage] += ['--region-config', args.region_config]
    extra[SKIP] = SURVEY_SKIPS[args.survey]
    surveyed = [stage for stage in SURVEY_STAGES if stage not in extra[SKIP]]
    if surveyed:
        extra['inventory'] = ['--survey', args.survey]
    for stage in surveyed:
        extra['package'] += ['--upstream', f'{stage}:public']
    if args.survey_seams and 'survey_detail' in surveyed:
        extra['survey_detail'] += ['--reviewed-seams', args.survey_seams]
    if args.provenance:
        extra['select'] += ['--provenance', args.provenance]
    for source_id in args.exclude_source or ():
        extra['select'] += ['--exclude-source', source_id]
    for name in ('coarse', 'water', 'coarse-source', 'coarse-date'):
        if value := getattr(args, name.replace('-', '_')):
            extra['zone'] += [f'--{name}', value]
    if args.shore_edge:
        extra['tiles'] += ['--water', args.water]
        if getattr(args, 'reuse_tiles', None):
            extra['tiles'] += ['--reuse-tiles', *args.reuse_tiles]
        # The fine Trinidad overview has reproducible steps inside individual
        # BlueTopo files. Keep the rollout limited to this verified input family.
        if args.region == 'trinidad-klamath' and contour_set == 'm-v1':
            extra['tiles'].append('--bluetopo-lighting')
    if args.qa_support:
        extra['qa'] += ['--support', args.qa_support]
    for zoom, path in args.qa_fine_proof or ():
        extra['qa'] += ['--fine-proof', zoom, path]
    return extra


def missing_inputs(args, through):
    """``[(stage, [flag, ...])]`` for every stage of the chain whose required inputs were not given."""
    rows = []
    chain = chain_through(through)
    if 'zone' in chain and args.coarse and not args.coarse_source:
        rows.append(('zone', ['--coarse-source']))
    if 'shots' in chain and not args.basemap:
        rows.append(('shots', ['--basemap']))
    return rows


def bind_zone_inputs(cfg, out, region, zone):
    """Fill only omitted options from verified producer outputs without taking locks."""
    flags = zone[::2]
    if '--coarse' in flags and '--water' in flags:
        return

    from skippercast.relief import receipts

    class GuardedRegion(receipts.Region):
        def read(self, path):
            if under(path, cfg.forbidden_root):
                raise ValueError(f'zone receipt is under {cfg.forbidden_root}')
            return super().read(path)

        def resolve(self, recorded):
            path = super().resolve(recorded)
            if under(path, cfg.forbidden_root):
                raise ValueError(f'zone receipt output {path.name} is under {cfg.forbidden_root}')
            return path

        def locked(self, stage, scope):
            # Failed and in-flight receipts are both unusable here. Don't open producer locks.
            return False

    receipt_region = GuardedRegion(out, region)
    if under(receipt_region.stages_dir, cfg.forbidden_root):
        raise ValueError(f'zone receipt directory is under {cfg.forbidden_root}')

    def outputs(stage, *names):
        verdict = receipts.check(receipt_region, stage)
        if not verdict.done or verdict.receipt is None:
            raise ValueError(f'{stage} is not done ({verdict.state}: {verdict.reason})')
        for name in names:
            paths = [receipt_region.resolve(item['path']) for item in verdict.receipt['outputs']
                     if Path(item['path']).name == name]
            if len(paths) != 1:
                raise ValueError(f'{stage} receipt must name one {name} output')
            yield str(paths[0])

    if '--coarse' not in flags:
        if '--coarse-source' in flags:
            coarse, = outputs('coarse', 'coarse-3310.tif')
        else:
            coarse, report = outputs('coarse', 'coarse-3310.tif', 'coarse.json')
            doc = json.loads(Path(report).read_bytes())
            family = doc.get('family') if isinstance(doc, dict) else None
            if not isinstance(family, str) or not family.strip():
                raise ValueError('coarse.json has no family')
            zone += ['--coarse-source', family]
        zone += ['--coarse', coarse]
    if '--water' not in flags:
        water, = outputs('water', 'water.geojson')
        zone += ['--water', water]


def zone_input_problem(cfg, out, region, extra):
    """Check external producer handoffs before select; bind again just before zone."""
    try:
        bind_zone_inputs(cfg, out, region, extra['zone'].copy())
    except (OSError, ValueError) as exc:
        return f'zone inputs: {exc}'
    return None


def attested_generation(raw, region, stage):
    doc = json.loads(raw)
    if not isinstance(doc, dict) or doc.get('region') != region or not isinstance(doc.get('stages'), list):
        raise ValueError('invalid status document')
    rows = [r for r in doc['stages'] if isinstance(r, dict) and r.get('key') == stage]
    if len(rows) != 1:
        raise ValueError(f'expected one {stage} status row')
    row = rows[0]
    if row.get('state') != 'done':
        raise ValueError(f'{stage} is not done ({row.get("state")}: {row.get("reason")})')
    generation = row.get('generation')
    if not isinstance(generation, str) or not HEX64.fullmatch(generation):
        raise ValueError(f'invalid {stage} generation')
    return generation


def bind_handoff(cfg, out, region, extra, raw, stage):
    generation = attested_generation(raw, region, stage)
    if stage == 'package':
        release = real(out) / region / 'release' / generation / 'release.json'
        if real(release) != release or under(release, cfg.forbidden_root):
            raise ValueError('release path is not a canonical local artifact')
        values = {'<generation>': generation, '<release-sha256>': hashlib.sha256(release.read_bytes()).hexdigest()}
        for downstream in ('qa', 'envelope'):
            extra[downstream] = [values.get(arg, arg) for arg in extra[downstream]]
    else:
        # The capture stage is content-addressed separately from the package.
        index = extra['qa'].index('--shots') + 1
        extra['qa'][index] = str(out / region / 'shots' / generation / 'shots.json')


def check_guards(cfg, out, norm, inputs=(), *, basemap=None):
    """Every start/continue guard as ``[(name, ok, detail)]``. Never raises on a host quirk:
    a value that cannot be read is a refusal."""
    checks = []
    stops = []
    for path in cfg.stop_files:
        try:
            Path(path).lstat()  # only a missing entry is absent; even a dangling symlink is a stop
        except FileNotFoundError:
            continue
        except OSError as exc:
            stops.append(f'cannot check {path}: {exc}')
        else:
            stops.append(f'{path} present')
    checks.append(('stop-file', not stops, '; '.join(stops) or 'none present'))
    try:
        pressure = cpu_some_avg60(cfg.proc_root)
        limit = cfg.fine_night[0] if night_active(cfg) else cfg.cpu_pressure_max
        checks.append(('cpu-pressure', pressure < limit,
                       f'some avg60 {pressure:g}% (refuse at >= {limit:g}%)'))
    except (OSError, ValueError) as exc:
        checks.append(('cpu-pressure', False, f'cannot read some avg60: {exc}'))
    root_bytes, root_source = root_floor(cfg)
    for name, path, floor, must_mount, source in (
            ('disk-root', cfg.root_path, root_bytes, False, f', {root_source}'),
            ('disk-backup', cfg.backup_path, cfg.backup_floor, True, '')):
        try:
            if must_mount and not cfg.is_mount(path):
                # an empty mountpoint directory reports its parent filesystem's free space
                checks.append((name, False, f'{path} is not a mounted filesystem'))
                continue
            free = int(cfg.free_bytes(path))
            checks.append((name, free >= floor,
                           f'{free / GB:.0f} GB free on {path} (floor {floor // GB} GB{source})'))
        except (OSError, ValueError) as exc:
            checks.append((name, False, f'cannot read free space on {path}: {exc}'))
    for name, path in (('out-root', out), ('norm-root', norm)):
        if path is None:
            checks.append((name, True, 'not given'))
        elif under(path, cfg.forbidden_root):
            checks.append((name, False, f'{path} is under {cfg.forbidden_root}'))
        else:
            checks.append((name, True, f'{path} is not under {cfg.forbidden_root}'))
    for path in inputs:
        bad = under(path, cfg.forbidden_root)
        checks.append(('input-path', not bad, f'{path} is {"" if bad else "not "}under {cfg.forbidden_root}'))
    if basemap is not None and not under(basemap, cfg.forbidden_root):
        # Both the lexical/comparable path and its actual target must be inside admitted read roots.
        allowed = basemap_allowed(cfg, basemap)
        try:
            ok = allowed and Path(basemap).is_file()
        except OSError:
            ok = False
        checks.append(('basemap', ok, f'{basemap} must be an existing file in an allowed read root'))
    checks.append(open_files_check(cfg))
    return checks


def stop_requested(path):
    """Why this run's own stop file stops it, or None. Like the mode stop files, an entry that
    cannot be checked counts as present."""
    try:
        Path(path).lstat()
    except FileNotFoundError:
        return None
    except OSError as exc:
        return f'cannot check {path}: {exc}'
    return f'{path} present'


def _limit(value):
    return 'unlimited' if value == resource.RLIM_INFINITY else str(value)


def open_files_check(cfg):
    """Whether this run's soft open-file limit is, or can be raised to, ``cfg.open_files_min``."""
    need = cfg.open_files_min
    try:
        soft, hard = cfg.get_open_files()
    except (OSError, ValueError) as exc:
        return 'open-files', False, f'cannot read the open-file limit: {exc}'
    state = f'soft {_limit(soft)}, hard {_limit(hard)}'
    if soft == resource.RLIM_INFINITY or soft >= need:
        return 'open-files', True, f'{state} (a run needs {need})'
    if hard == resource.RLIM_INFINITY or hard >= need:
        return 'open-files', True, f'{state}; a run raises the soft limit to {need}'
    return 'open-files', False, f'{state}: the hard limit is under the {need} a run needs (raise LimitNOFILE)'


def raise_open_files(cfg):
    """Raise the soft open-file limit to ``cfg.open_files_min`` for this run and the stages it
    starts (children inherit it). Returns a refusal detail, or None when the limit is enough."""
    need = cfg.open_files_min
    try:
        soft, hard = cfg.get_open_files()
        if soft == resource.RLIM_INFINITY or soft >= need:
            return None
        if hard != resource.RLIM_INFINITY and hard < need:
            return f'open-files: hard limit {hard} is under the {need} a run needs (raise LimitNOFILE)'
        cfg.set_open_files((need, hard))
        soft, _ = cfg.get_open_files()
    except (OSError, ValueError) as exc:
        return f'open-files: cannot raise the soft limit to {need}: {exc}'
    if soft != resource.RLIM_INFINITY and soft < need:
        return f'open-files: soft limit is still {soft} after raising it to {need}'
    say(f'run_region: open-file soft limit raised to {need} for this run')
    return None


def runs_script(argv):
    """Whether ``argv`` is ``run_region.py`` itself or a python interpreter running it, with any
    interpreter options in between (``python3 -u run_region.py``, ``python3 -X dev run_region.py``)."""
    if not argv:
        return False
    head = os.path.basename(argv[0])
    if head == 'run_region.py':
        return True
    if not head.startswith('python'):
        return False
    rest = iter(argv[1:])
    for arg in rest:
        if arg == '--' or not arg.startswith('-') or arg == '-':
            if arg == '--':
                arg = next(rest, '')
            return os.path.basename(arg) == 'run_region.py'
        if arg == '-c':
            return False
        if arg == '-m':
            return os.path.basename(next(rest, '')).split('.')[-1] == 'run_region'
        if arg in ('-W', '-X'):
            next(rest, None)  # the option's separate value
    return False


def other_runs(cfg):
    """Pids of the other ``run_region.py`` processes. A wrapper such as ``timeout`` or ``nice`` is
    its own pid and is not counted twice. Raises OSError when the process table cannot be read:
    an unknown count must not be mistaken for zero."""
    found = []
    for name in os.listdir(cfg.proc_root):
        if not name.isdigit() or int(name) == cfg.pid:
            continue
        try:
            raw = (Path(cfg.proc_root) / name / 'cmdline').read_bytes()
        except (FileNotFoundError, ProcessLookupError):
            continue  # the process ended between the listing and the read
        argv = [a.decode('utf-8', 'replace') for a in raw.split(b'\0') if a]
        if runs_script(argv):
            found.append(int(name))
    return sorted(found)


def _slot_dir(cfg, create):
    """The slot directory, verified to be a real directory of this user that nobody else can write.
    Returns None when it does not exist and ``create`` is false. Raises OSError otherwise."""
    path = Path(cfg.slot_dir)
    if create:
        try:
            os.mkdir(path, 0o700)
        except FileExistsError:
            pass
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        if create:
            raise
        return None
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise OSError(errno.EPERM, f'slot directory {path} is not a private directory of this user')
    return path


def slots_held(cfg):
    """Dry-run probe: how many of the box-wide run slots are locked now. Creates nothing."""
    directory = _slot_dir(cfg, create=False)
    held = 0
    for index in range(cfg.max_runs) if directory else ():
        try:
            fd = os.open(directory / f'slot-{index}', os.O_RDONLY | os.O_NOFOLLOW)
        except FileNotFoundError:
            continue
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno not in (errno.EAGAIN, errno.EACCES):
                raise
            held += 1
        finally:
            os.close(fd)
    return held


def acquire_slot(cfg):
    """Take one of ``cfg.max_runs`` box-wide advisory slot locks; returns the fd, or None when all
    are held. The kernel grants each lock to one open file description, so two simultaneous
    starts cannot both take the last slot, and a dead run frees its slot."""
    directory = _slot_dir(cfg, create=True)
    for index in range(cfg.max_runs):
        fd = os.open(directory / f'slot-{index}', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            os.close(fd)
            if exc.errno in (errno.EAGAIN, errno.EACCES):
                continue
            raise
        os.ftruncate(fd, 0)
        os.write(fd, f'pid {cfg.pid}\n'.encode())
        return fd
    return None


def lock_path(out, region):
    return Path(out) / region / LOCK_NAME


def lock_is_held(out, region):
    """Dry-run probe: whether another process holds the region lock. Creates nothing."""
    try:
        fd = os.open(lock_path(out, region), os.O_RDONLY)
    except OSError:
        return False
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except OSError as exc:
        return exc.errno in (errno.EAGAIN, errno.EACCES)
    finally:
        os.close(fd)
    return False


def acquire_lock(cfg, out, region):
    """Open and exclusively lock OUT/<region>/.run_region.lock; returns the fd or None if held."""
    region_dir = Path(out) / region
    region_dir.mkdir(exist_ok=True)
    if not under(region_dir, out) or real(region_dir).parent != real(out):
        raise RuntimeError(f'{region_dir} leaves {out}')
    fd = os.open(region_dir / LOCK_NAME, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o644)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        os.close(fd)
        if exc.errno in (errno.EAGAIN, errno.EACCES):
            return None
        raise
    os.ftruncate(fd, 0)
    os.write(fd, f'pid {cfg.pid}\nstarted {time.strftime("%Y-%m-%dT%H:%M:%S%z")}\n'.encode())
    return fd


def say(text):
    print(text, flush=True)


def _iso(moment):
    return moment.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def step_state(code):
    """The run-log state of one finished step from its exit code (module docstring)."""
    return EXIT_STATES.get(code, 'failed') if code else 'ok'


def receipt_file(out, region, stage, extra):
    """The receipt a stage step writes: ``OUT/<region>/stages/<stage>[.<scope>].json``."""
    args = list((extra or {}).get(stage, ()))
    scope = args[args.index('--scope') + 1] if '--scope' in args[:-1] else None
    name = stage.replace('-', '_')  # region.py's module name, which is the receipt's stage name
    return Path(out) / region / 'stages' / (f'{name}.json' if scope is None else f'{name}.{scope}.json')


def _attempt(doc):
    """(generation, attempt, started) of one receipt record, or None when any of them is missing or malformed."""
    if not isinstance(doc, dict):
        return None
    mark = doc.get('generation'), doc.get('attempt'), doc.get('started')
    return mark if isinstance(mark[0], str) and type(mark[1]) is int and isinstance(mark[2], str) else None


def read_receipt_doc(path):
    """A receipt's JSON object, or None when it is absent, a symlink, unreadable or not an object."""
    try:
        if path.is_symlink():
            return None
        doc = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return doc if isinstance(doc, dict) else None


def attempts_on_record(doc):
    """Every attempt a receipt records, current and ``generation_history``, as (generation, attempt, started)."""
    if doc is None:
        return set()
    history = doc.get('generation_history')
    rows = [doc, *(history.values() if isinstance(history, dict) else ())]
    return {mark for mark in map(_attempt, rows) if mark is not None}


def exit_zero_state(before, after):
    """``unchanged`` when the receipt after an exit-0 step is ok and records an attempt it already held before, else ``ok``."""
    mark = _attempt(after)
    if mark is not None and after.get('status') == 'ok' and mark in attempts_on_record(before):
        return 'unchanged'
    return 'ok'


class RunLog:
    """``OUT/<region>/runs/<stamp>-p<pid>.json``, rewritten atomically after every step.

    Every write goes through a descriptor of the verified ``runs`` directory: the directory
    and the region directory are opened without following symlinks, the temporary file is
    created exclusively (``O_EXCL | O_NOFOLLOW``) inside it and renamed in it, so neither a
    redirected ``runs`` nor a planted temporary path can send the log elsewhere.
    """

    def __init__(self, cfg, out, region, through):
        self.cfg = cfg
        started = cfg.clock()
        self.path = out / region / RUNS_DIR / f'{started.astimezone(timezone.utc):%Y%m%dT%H%M%SZ}-p{cfg.pid}.json'
        # This run only: a later run of the region gets a new name, so a stop file never needs removing.
        self.stop_path = Path(cfg.slot_dir) / f'stop-{region}-{self.path.stem}'
        self.doc = {'schema': RUN_LOG_SCHEMA, 'region': region, 'through': through, 'started': _iso(started),
                    'ended': None, 'outcome': 'running', 'exit': None, 'reason': None,
                    'stop_file': str(self.stop_path), 'steps': []}
        self.broken = False
        self.dir_fd = None
        try:
            self.dir_fd = self._open_runs_dir(out, region)
        except OSError as exc:
            self._warn(exc)
        self.save()

    @staticmethod
    def _open_runs_dir(out, region):
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        region_fd = os.open(Path(out) / region, flags)
        try:
            try:
                os.mkdir(RUNS_DIR, 0o755, dir_fd=region_fd)
            except FileExistsError:
                pass
            return os.open(RUNS_DIR, flags, dir_fd=region_fd)
        finally:
            os.close(region_fd)

    def _warn(self, exc):
        # stderr: stdout's last line is the run's result (completion, stop reason or R8 packet),
        # and the final log write happens after it.
        self.broken = True
        print(f'run_region: warning: cannot write the run log {self.path}: {exc} (the chain continues)',
              file=sys.stderr, flush=True)

    def step(self, name, code, state, seconds):
        self.doc['steps'].append({'step': name, 'exit': code, 'state': state, 'seconds': round(seconds, 1)})
        self.save()

    def finish(self, outcome, code, reason=None):
        self.doc.update(ended=_iso(self.cfg.clock()), outcome=outcome, exit=code, reason=reason)
        self.save()

    def save(self):
        if self.broken:
            return
        tmp = f'.{self.path.name}.tmp-{os.urandom(6).hex()}'
        data = (json.dumps(self.doc, indent=1) + '\n').encode()
        try:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=self.dir_fd)
            try:
                with os.fdopen(fd, 'wb') as handle:
                    handle.write(data)
                os.replace(tmp, self.path.name, src_dir_fd=self.dir_fd, dst_dir_fd=self.dir_fd)
            except OSError:
                try:
                    os.unlink(tmp, dir_fd=self.dir_fd)
                except OSError:
                    pass
                raise
        except OSError as exc:
            self._warn(exc)

    def close(self):
        if self.dir_fd is not None:
            os.close(self.dir_fd)
            self.dir_fd = None

    def table(self):
        rows = [(s['step'], s['state'], f'{s["seconds"]:.1f}') for s in self.doc['steps']]
        width = max([len('step'), *(len(r[0]) for r in rows)])
        lines = [f'run log {self.path}', f'  {"step":<{width}}  {"state":<13}  seconds']
        lines += [f'  {step:<{width}}  {state:<13}  {seconds:>7}' for step, state, seconds in rows]
        return '\n'.join(lines)


def planned_links(region, out, extra):
    """The direct upstream keys this run's stages will record, where its arguments fix them.

    Build stages record region.py's links for their argv (inventory's follow --survey); package
    records exactly its --upstream flags (a terrain-only region drops contours). The other main()
    stages fix theirs in code, so their receipts' links stand.
    """
    if __package__:
        from . import region as region_cli
    else:
        import region as region_cli
    from skippercast.relief import receipts

    links = {}
    for stage in chain_through(STAGES[-1], extra.get(SKIP, ())):
        argv = stage_argv(stage, region, out, extra)
        if stage == 'package':
            links[stage] = {receipts.Ref.parse(value).key
                            for flag, value in zip(argv, argv[1:]) if flag == '--upstream'}
            continue
        try:
            module = region_cli.resolve_stage(stage)
        except ImportError:
            # A dry run needs no GIS: select (a main() stage) imports Rasterio, which a no-GIS lane
            # lacks, so a stage this lane cannot import keeps its receipt's links.
            continue
        if not callable(getattr(module, 'build', None)):
            continue
        if callable(getattr(module, 'upstream', None)):
            args = region_cli.stage_parser(stage, module).parse_args(argv)
        else:  # fixed UPSTREAM: only the scope matters, so a dry run's unbound inputs need not parse
            scopes = [value for flag, value in zip(argv, argv[1:]) if flag == '--scope']
            args = argparse.Namespace(scope=scopes[-1] if scopes else None)
        links[receipts.Ref(stage, args.scope).key] = {ref.key for ref in region_cli.stage_upstream(module, args)}
    return links


def show_rebuild_plan(cfg, out, region, extra):
    if __package__:
        from . import rebuild_plan as report
    else:
        import rebuild_plan as report

    stages = out / region / 'stages'
    if under(out, cfg.forbidden_root) or under(stages, cfg.forbidden_root):
        say('rebuild plan unavailable: receipt directory is under the forbidden root')
        return
    try:
        # The planner reads every *.json receipt, including scoped and symlinked files.
        if any(under(path, cfg.forbidden_root) for path in stages.glob('*.json')):
            say('rebuild plan unavailable: receipt is under the forbidden root')
            return
        survey = tuple(stage for stage in SURVEY_STAGES if stage not in extra.get(SKIP, ()))
        rows = report._region_plan(out, region, report._stage_digests(), survey=survey,
                                   upstream=planned_links(region, out, extra), contour_metre='contours' in extra)
    except (OSError, ValueError, TypeError, LookupError, AttributeError, ImportError) as exc:
        say(f'rebuild plan unavailable: {exc}')
        return
    say("rebuild plan (from receipts and this run's upstream links):")
    for row in rows:
        reasons = ', '.join(row['reasons']) or '-'
        say(f"  {row['stage']} {row['action']} ({reasons})")


def dry_run(cfg, region, out, norm, through, extra, inputs, missing, basemap, *, show_plan):
    source_root = Path(__file__).resolve().parents[2] / 'src'
    if str(source_root) not in sys.path:
        sys.path.insert(0, str(source_root))
    from skippercast.relief.render_config import resolve_style

    say(f'run_region dry run: region {region}, through {through}, out {out}')
    try:
        version, style = resolve_style(region)
        say(f"tiles style: {version}; B={style.digest('baked') if style is not None else '(legacy)'}")
    except (OSError, ValueError) as exc:
        say(f'  REFUSE tiles style: {exc}')
        if 'tiles' in chain_through(through):
            missing = [*missing, ('tiles', ('valid render recipe',))]
    if 'census-bind' in extra:
        say('inputs for census-bind: --census (option), --census-sha256 (option)')
    zone_problem = None
    if 'zone' in chain_through(through):
        if show_plan and not any(stage == 'zone' for stage, _ in missing):
            zone_problem = zone_input_problem(cfg, out, region, extra)
        zone = extra['zone']
        flags = zone[::2]
        sources = []
        for flag, producer in ZONE_STAGE_INPUTS.items():
            if flag in flags:
                sources.append(f'{flag} (option)')
            elif flag == '--coarse-source' and '--coarse' in flags:
                sources.append(f'{flag} (missing option)')
            else:
                sources.append(f'{flag} (stage {producer})')
                label = 'family' if flag == '--coarse-source' else 'output'
                zone += [flag, f'<{producer} {label}>']
        say('inputs for zone: ' + ', '.join(sources))
    say('chain (in order, each as a subprocess under ' + ' '.join(cfg.prefix) + '):')
    for index, (stage, attest) in enumerate(steps_through(through, extra), 1):
        note = f'  # verify {attest}' if attest else ''
        say(f'  {index:>2}. {" ".join(stage_command(cfg, stage, region, out, extra))}{note}')
    later = chain_through(STAGES[-1], extra.get(SKIP, ()))[len(chain_through(through, extra.get(SKIP, ()))):]
    say('not run: ' + (', '.join(later) or '(none)'))
    if extra.get(SKIP):
        say('skipped (--survey): ' + ', '.join(extra[SKIP]))
    if through == 'envelope':
        say('r8 packet: after envelope')
    if show_plan:
        show_rebuild_plan(cfg, out, region, extra)
    say('guards (re-checked before every stage):')
    refused = bool(missing or zone_problem)
    for stage, flags in missing:
        say(f'  REFUSE {stage} inputs: a real run through {through} needs ' + ', '.join(flags))
    if zone_problem:
        say(f'  REFUSE {zone_problem}')
    if 'shots' in chain_through(through, extra.get(SKIP, ())) and (shots_problem := shots_runtime_problem(cfg)):
        say(f'  REFUSE {shots_problem}')
        refused = True
    for name, ok, detail in check_guards(cfg, out, norm, inputs, basemap=basemap):
        say(f'  {"ok     " if ok else "REFUSE "}{name}: {detail}')
        refused = refused or not ok
    held = lock_is_held(out, region)
    say(f'  {"REFUSE " if held else "ok     "}region-lock: {lock_path(out, region)} '
        f'{"is held by another run" if held else "is free"}')
    try:
        others = other_runs(cfg)
        held_slots = slots_held(cfg)
        capped = len(others) + 1 > cfg.max_runs or held_slots >= cfg.max_runs
        cap_detail = (f'{len(others)} other run_region.py process(es), {held_slots} run slot(s) held, '
                      f'at most {cfg.max_runs} on the box including this one')
    except OSError as exc:
        capped = True
        cap_detail = f'cannot establish how many runs are on the box: {exc}'
    say(f'  {"REFUSE " if capped else "ok     "}run-cap: {cap_detail}')
    say('dry run: ' + ('a real run would be refused now' if refused or held or capped else 'a real run would start')
        + '; nothing was run and nothing was written')
    return 0


def refusal(cfg, out, norm, inputs, basemap):
    return [f'{name}: {detail}' for name, ok, detail in check_guards(cfg, out, norm, inputs, basemap=basemap) if not ok]


def pressure_only(problems):
    """True when a readable CPU pressure is the only refusal (an unreadable one is not waited out)."""
    return bool(problems) and all(problem.startswith('cpu-pressure: some avg60 ') for problem in problems)


def run_cap_refusal(cfg):
    try:
        others = other_runs(cfg)
    except OSError as exc:  # fail closed: an unreadable process table is not "no other runs"
        return EXIT_REFUSED, f'cannot establish how many runs are on the box: {exc}'
    if len(others) + 1 > cfg.max_runs:
        return (EXIT_RUNNING, f'{len(others)} other run_region.py process(es) already running '
                f'(pids {", ".join(map(str, others))}); at most {cfg.max_runs} at once')
    return None


def run_chain(cfg, region, out, norm, through, extra, inputs, basemap):
    if cap := run_cap_refusal(cfg):
        code, detail = cap
        say(f'run_region: refused: {detail}')
        return code
    problems = refusal(cfg, out, norm, inputs, basemap)  # before any lock, so a refused run leaves no file behind
    if not problems and 'zone' in chain_through(through):
        if problem := zone_input_problem(cfg, out, region, extra):
            problems.append(problem)
    if 'shots' in chain_through(through, extra.get(SKIP, ())) and (problem := shots_runtime_problem(cfg)):
        problems.append(problem)
    if problems:
        first = 'census-bind' if 'census-bind' in extra else STAGES[0]
        say(f'run_region: refused before {first}: ' + '; '.join(problems))
        return EXIT_REFUSED
    if problem := raise_open_files(cfg):  # before any lock or slot; every stage inherits the raised limit
        say(f'run_region: refused: {problem}')
        return EXIT_REFUSED
    try:
        slot = acquire_slot(cfg)  # the atomic box-wide cap; the /proc scan above is only a second check
    except OSError as exc:
        say(f'run_region: refused: cannot take a run slot: {exc}')
        return EXIT_REFUSED
    if slot is None:
        say(f'run_region: refused: {cfg.max_runs} runs already hold the box run slots; at most {cfg.max_runs} at once')
        return EXIT_RUNNING
    try:
        return run_locked(cfg, region, out, norm, through, extra, inputs, basemap)
    finally:
        os.close(slot)


def print_r8_packet(cfg, region, out):
    command = [*stage_prefix(cfg), cfg.python, '-B', str(cfg.r8_packet_py), '--out', str(out), region]
    try:
        result = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, text=True, errors='replace')
    except OSError as exc:
        reason = f'cannot start the command: {exc}'
    else:
        print(result.stdout, end='', flush=True)
        if not result.returncode:
            return 0
        heading = f'NOT READY {region}: '
        reason = (result.stdout.rstrip('\n').removeprefix(heading) if result.stdout.startswith(heading)
                  else result.stderr.strip() or f'r8_packet.py exit {result.returncode}')
    say(f'run_region: envelope written but R8 packet NOT READY: {reason}')
    return 1


def run_locked(cfg, region, out, norm, through, extra, inputs, basemap):
    try:
        fd = acquire_lock(cfg, out, region)
    except (OSError, RuntimeError) as exc:
        say(f'run_region: refused: cannot take the region lock: {exc}')
        return EXIT_REFUSED
    if fd is None:
        say(f'run_region: refused: region {region} already has a run (lock {lock_path(out, region)})')
        return EXIT_RUNNING
    log = RunLog(cfg, out, region, through)
    say(f'run_region: to stop this run before its next stage, create {log.stop_path}')

    def end(outcome, code, reason):
        # The table comes first, so the run's last line stays the reason it stopped.
        log.finish(outcome, code, reason)
        say(log.table())
        say(f'run_region: {reason}')
        return code

    try:
        for index, (stage, attest) in enumerate(steps_through(through, extra)):
            if stopped := stop_requested(log.stop_path):
                return end('stopped', EXIT_STOPPED, f'stopped by stop file before {stage}: {stopped}')
            problems = refusal(cfg, out, norm, inputs, basemap)
            waited = 0.0
            while index and pressure_only(problems) and waited < cfg.pressure_wait_s:
                if not waited:
                    say(f'run_region: waiting before {stage}: {problems[0]} (re-check every '
                        f'{cfg.pressure_poll_s:g} s, up to {cfg.pressure_wait_s:g} s)')
                cfg.sleep(cfg.pressure_poll_s)
                waited += cfg.pressure_poll_s
                if stopped := stop_requested(log.stop_path):
                    return end('stopped', EXIT_STOPPED, f'stopped by stop file before {stage}: {stopped}')
                problems = refusal(cfg, out, norm, inputs, basemap)
            if problems:
                after = f' (after waiting {waited:g} s)' if waited else ''
                return end('refused', EXIT_REFUSED, f'refused before {stage}{after}: ' + '; '.join(problems))
            if waited:
                say(f'run_region: cpu pressure cleared after {waited:g} s; continuing with {stage}')
            if cap := run_cap_refusal(cfg):
                code, detail = cap
                return end('refused', code, f'refused before {stage}: {detail}')
            if stage == 'zone':
                try:
                    bind_zone_inputs(cfg, out, region, extra['zone'])
                except (OSError, ValueError) as exc:
                    return end('refused', EXIT_REFUSED, f'refused before zone: {exc}')
            command = stage_command(cfg, stage, region, out, extra)
            label = f'status for {attest}' if attest else stage
            step = f'status:{attest}' if attest else stage
            receipt = None if attest else receipt_file(out, region, stage, extra)
            before = read_receipt_doc(receipt) if receipt else None
            say(f'run_region: stage {label}: ' + ' '.join(command))
            started = time.monotonic()
            try:
                result = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=bool(attest))
            except OSError as exc:
                log.step(step, None, 'failed', time.monotonic() - started)
                return end('stopped', 1, f'STOPPED at {label}: cannot start the command: {exc}')
            code = result.returncode
            seconds = time.monotonic() - started
            if code == 0:
                if attest:
                    try:
                        bind_handoff(cfg, out, region, extra, result.stdout, attest)
                    except (OSError, ValueError) as exc:
                        log.step(step, 0, 'failed', seconds)
                        return end('stopped', EXIT_REFUSED, f'STOPPED at {label}: {exc}')
                state = exit_zero_state(before, read_receipt_doc(receipt)) if receipt else step_state(0)
                log.step(step, 0, state, seconds)
                say(f'run_region: stage {label}: exit 0 ({seconds:.1f}s)' + (', unchanged' if state == 'unchanged' else ''))
                if stage == 'select' and not attest and (held := symlinked_census_rows(out, region)
                                                         or unnormalized_bluetopo(cfg, out, region, norm,
                                                                                  extra.get('select', ()))
                                                         or cfg.spacing_check(cfg, out, region,
                                                                              **selected_set(extra))):
                    return end('stopped', EXIT_HELD, f'HELD after select: {held}')
                continue
            log.step(step, code, step_state(code), seconds)
            if attest and result.stderr:
                say(result.stderr.decode(errors='replace').rstrip())
            if code == EXIT_USAGE:
                return end('stopped', EXIT_USAGE, f'STOPPED at {label}: not available (region.py exit 2: no such '
                           f'stage module on this checkout, or a usage error; see its message above)')
            return end('stopped', code if 0 < code < 256 else 1, f'STOPPED at {label}: exit {code}')
        say(log.table())
        stages = [s['state'] for s in log.doc['steps'] if not s['step'].startswith('status:')]
        idle = bool(stages) and all(state == 'unchanged' for state in stages)
        say(f'run_region: {region} complete through {through}' + (': nothing to do, every stage unchanged' if idle else ''))
        # Keep the region lock until the packet has read the just-built evidence.
        code = print_r8_packet(cfg, region, out) if through == 'envelope' else 0
        log.finish('complete' if code == 0 else 'stopped', code,
                   ('nothing to do' if idle else None) if code == 0 else 'envelope written but R8 packet NOT READY')
        return code
    except KeyboardInterrupt:
        log.finish('interrupted', 130, 'interrupted')
        raise
    finally:
        log.close()
        os.close(fd)  # releases the lock


def parse(argv):
    parser = argparse.ArgumentParser(prog='run_region.py', description='Run one region through the relief stage chain, guarded.',
                                     epilog='stages: ' + ' '.join(STAGES))
    parser.add_argument('region', help='region id (a line of regions.tsv)')
    parser.add_argument('--out', default=os.environ.get('SC_RELIEF_OUT') or None,
                        help='pipeline output root OUT (default $SC_RELIEF_OUT; required except for dry runs)')
    parser.add_argument('--through', help='last stage to run (required except for a full dry-run preview): '
                        + ', '.join(STAGES))
    parser.add_argument('--norm', help='normalized cache NORM: checked against the private-vault guard and passed '
                        f'to select as --cache (default $SC_RELIEF_NORM when set, else {DEFAULT_NORM})')
    parser.add_argument('--scope', default='public', choices=('public', 'private'),
                        help='scope of the scoped stages mosaic, tiles and zone (default public)')
    parser.add_argument('--survey', default='none', choices=tuple(SURVEY_SKIPS),
                        help='survey layers in the release: none (default; no survey stage), detail '
                        '(survey_detail only) or detail-and-gap (survey_detail and survey_gap)')
    parser.add_argument('--survey-seams', help='survey_detail input: reviewed sc-survey-seams/1 record of no-survey '
                        'clip seams to leave out (needs --survey detail or detail-and-gap)')
    parser.add_argument('--contour-set', choices=('m-v1',),
                        help='opt into metre contours (default: ft-v3 for kit styles, ft-v2 for legacy)')
    parser.add_argument('--basemap', help='local basemap PMTiles (required for shots, qa and envelope)')
    parser.add_argument('--node', help='local Node >= 22 executable for shots (default: node on PATH)')
    parser.add_argument('--shots-camera', nargs=2, type=float, metavar=('LON', 'LAT'),
                        help='fixed WGS84 camera for shots, inside release bounds '
                             '(default: region.json harbor inside the release, else release centre)')
    parser.add_argument('--qa-support', help='qa option: mosaic support_class TIFF')
    parser.add_argument('--qa-fine-proof', nargs=2, action='append', metavar=('ZOOM', 'PATH'),
                        help='qa option: fine-support raster for zoom 16 or 17 (z16/z17 also accepted; qa receives 16/17); repeat per zoom')
    parser.add_argument('--region-config', help='region config file for select, mosaic, tiles and zone (default: regions/<id>/region.json)')
    parser.add_argument('--provenance', help='select input: source-label file (PROVENANCE-LABELS.json); default is '
                        "select's own ($SC_RELIEF_PROVENANCE, else the working directory)")
    parser.add_argument('--census', help='local census to bind before select')
    parser.add_argument('--exclude-source', action='append', default=[], metavar='REGISTRY_ID',
                        help='select option: skip census rows bound to this registry source id (repeatable)')
    parser.add_argument('--census-sha256', help='expected SHA-256 of --census (required with --census)')
    parser.add_argument('--coarse', help='zone input: EPSG:3310 elevation TIFF (defaults to done coarse output)')
    parser.add_argument('--water', help='zone input: WGS84 ocean-water GeoJSON (defaults to done water output)')
    parser.add_argument('--shore-edge', action='store_true',
                        help='also give tiles the --water GeoJSON: relief ends at the NOAA shoreline (needs --water)')
    add_tile_reuse(parser)
    parser.add_argument('--coarse-source', help='zone source ID (required with --coarse; otherwise defaults to the coarse family)')
    parser.add_argument('--coarse-date', help='zone input: optional date of --coarse')
    parser.add_argument('--inputs', metavar='FILE', help='region input record (sc-run-inputs/1), with SHA-256 pinned files')
    parser.add_argument('--dry-run', action='store_true', help='print the chain and the guard state; run nothing')
    args = parser.parse_args(argv)
    if args.inputs is None:
        resolve_options(args, parser)
    return parser, args


def resolve_options(args, parser, pins=()):
    if bool(args.census) != bool(args.census_sha256):
        parser.error('--census and --census-sha256 must be given together')
    args.norm = effective_norm(args.norm)  # resolved once: guarded and forwarded as the very same path
    # every file input is likewise fixed once here: the spelling the guard resolves is the spelling forwarded
    for name in PATH_OPTIONS:
        if name in pins or getattr(args, name):
            setattr(args, name, spelled(getattr(args, name)))
    if args.qa_fine_proof:
        args.qa_fine_proof = [(fine_zoom(parser, zoom), spelled(path)) for zoom, path in args.qa_fine_proof]



def main(argv=None, cfg=None):
    cfg = cfg or Config()
    parser, args = parse(sys.argv[1:] if argv is None else list(argv))
    full_preview = args.dry_run and args.through is None
    if full_preview:
        args.through = STAGES[-1]
    elif args.through is None:
        parser.error('the following arguments are required: --through')
    if not REGION_ID.fullmatch(args.region):
        parser.error(f'bad region id {args.region!r}: lower-case letters, digits and hyphens')
    if args.through == 'normalize':
        parser.error('normalize is a separate, guarded per-source step: run region.py normalize --source PATH '
                     'once per held source before starting run_region.py')
    if args.through not in STAGES:
        parser.error(f'unknown stage {args.through!r}; stages: {", ".join(STAGES)}')
    if args.shots_camera is not None:
        lon, lat = args.shots_camera
        if not (-180 <= lon <= 180 and -90 <= lat <= 90):
            parser.error('--shots-camera needs WGS84 longitude in [-180, 180] and latitude in [-90, 90]')
        if 'shots' not in chain_through(args.through):
            parser.error('--shots-camera requires shots or a later stage')
    if args.through in SURVEY_SKIPS[args.survey]:
        parser.error(f'--survey {args.survey} skips {args.through}; choose a stage this chain runs '
                     '(survey stages run only with --survey detail or detail-and-gap)')
    if args.survey_seams and args.survey == 'none':
        parser.error('--survey-seams is a survey_detail input; use --survey detail or detail-and-gap')
    if args.scope != 'public' and any(stage in chain_through(args.through, SURVEY_SKIPS[args.survey])
                                      for stage in SURVEY_STAGES):
        parser.error(f'the chain reaches the public-only survey stages; with --scope {args.scope} '
                     'use --survey none or stop before survey_detail')
    if args.out is None and not args.dry_run:
        parser.error('the following arguments are required: --out')
    out = Path(os.path.abspath(os.path.expanduser(args.out))) if args.out is not None else Path('<OUT>')
    if args.out is not None and not out.is_dir():
        parser.error(f'--out {out} is not an existing directory')
    if args.inputs is not None:
        if under(args.inputs, cfg.forbidden_root):
            say(f'run_region: refused --inputs: {args.inputs} is under {cfg.forbidden_root}')
            return EXIT_REFUSED
        record_digest, pins = load_inputs(args, parser)
        resolve_options(args, parser, pins)
        checks = {name: input_problem(cfg, name, getattr(args, name), pin) for name, pin in pins.items()}
        if args.dry_run:
            say(f'inputs from {args.inputs} (sha256 {record_digest})')
            for name, problem in checks.items():
                say(f'  {name}: MISMATCH ({problem})' if problem else f'  {name}: ok')
        else:
            for name, problem in checks.items():
                if problem:
                    say(f'run_region: refused input {name}: {problem}')
        if any(checks.values()):
            return EXIT_REFUSED
    if args.shore_edge and not args.water:
        parser.error('--shore-edge needs --water (the reviewed NOAA ocean GeoJSON) given or pinned')
    try:
        validate_tile_reuse(cfg, args, out)
    except (ValueError, OSError) as exc:
        parser.error(str(exc))
    norm = args.norm
    missing = missing_inputs(args, args.through)
    if missing and not full_preview:
        parser.error('; '.join(f'the chain reaches {stage}, which needs {", ".join(flags)}' for stage, flags in missing))
    if args.out is None:
        missing = [('pipeline', ('--out',)), *missing]
    extra = stage_extras(args, out)
    # the very spellings stage_extras forwards, so guard and child see one path
    inputs = [Path(p) for p in (*(getattr(args, name) for name in PATH_OPTIONS),
                                *(path for _, path in args.qa_fine_proof or ())) if p]
    if args.dry_run:
        # Lazy imports for the preview must not create bytecode caches on a cold checkout.
        previous = sys.dont_write_bytecode
        sys.dont_write_bytecode = True
        try:
            return dry_run(cfg, args.region, out, norm, args.through, extra, inputs, missing, args.basemap,
                           show_plan=args.out is not None)
        finally:
            sys.dont_write_bytecode = previous
    try:
        if argv is None and os.environ.get('MAPRUN') == '1':
            cfg.fine_night = fine_admission(cfg, Path.home() / 'agent-work', os.getppid(), [sys.executable, *sys.argv])
            if night_active(cfg):
                say(f'run_region: fine night admission until {cfg.fine_night[1]}, '
                    f'CPU pressure below {cfg.fine_night[0]}%, nice {os.getpriority(os.PRIO_PROCESS, 0)}, idle I/O')
        return run_chain(cfg, args.region, out, norm, args.through, extra, inputs, args.basemap)
    except KeyboardInterrupt:
        say('run_region: interrupted')
        return 130


if __name__ == '__main__':
    # Prefer this checkout, as region.py does, for receipt verification.
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'src'))
    sys.exit(main())
