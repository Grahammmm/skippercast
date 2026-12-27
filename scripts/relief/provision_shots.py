#!/usr/bin/env python3
"""Give a fresh producer worktree the node packages its shots stage needs, by hard-linking a donor's.

A fresh `git worktree` has no node_modules, so run_region refuses it at shots (and region_fine at
submission). The fix so far was a hand-typed compound command, which the agent command guard refuses
(AGE-2585 d49451fd). This script is that step as one plain command:

    python scripts/relief/provision_shots.py --donor <checkout with node_modules>

It links (never copies) the donor's node_modules into THIS checkout, only when the donor's
package.json, pnpm-lock.yaml and pnpm-workspace.yaml are byte-equal to this checkout's, so the
packages are exactly the ones this lock would install. The tree is built beside the target and
renamed into place, so a failure leaves no half tree. Nothing is downloaded or run.
"""
import argparse
import os
from pathlib import Path
import shutil
import sys

sys.dont_write_bytecode = True
if __package__:
    from . import run_region as rr
else:
    import run_region as rr

ROOT = Path(__file__).resolve().parents[2]
LOCK_FILES = ('package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml')


def provision(root, donor):
    """Link donor/node_modules into root/node_modules; return the message to print. Raises ValueError."""
    root, donor = Path(root).resolve(), Path(donor).resolve()
    target = root / 'node_modules'
    if rr.shots_runtime_problem(rr.Config(node_modules=target), browser=False) is None:
        return f'already provisioned: {target}'
    if target.exists() or target.is_symlink():
        raise ValueError(f'{target} exists but lacks the shots packages; it is not replaced, move it aside first')
    if donor == root:
        raise ValueError('the donor is this checkout')
    for name in LOCK_FILES:
        mine, theirs = root / name, donor / name
        if not theirs.is_file() or mine.read_bytes() != theirs.read_bytes():
            raise ValueError(f'donor {name} differs from this checkout\'s (or is missing): its packages would not match')
    source = donor / 'node_modules'
    if problem := rr.shots_runtime_problem(rr.Config(node_modules=source), browser=False):
        raise ValueError(f'donor cannot serve: {problem}')
    staging = root / f'.node_modules.provision-{os.getpid()}'
    try:
        shutil.copytree(source, staging, symlinks=True, copy_function=os.link)
        os.rename(staging, target)
    except OSError as exc:  # shutil.Error (per-file link failures, e.g. EXDEV) is an OSError subclass
        shutil.rmtree(staging, ignore_errors=True)
        if isinstance(exc, shutil.Error):
            failed = exc.args[0] if exc.args and isinstance(exc.args[0], list) else []
            first = f' (first: {failed[0][0]}: {failed[0][2]})' if failed else ''
            raise ValueError(f'{len(failed)} file(s) could not be hard-linked{first}; the donor must be on the '
                             'same filesystem; nothing was written') from exc
        raise
    if problem := rr.shots_runtime_problem(rr.Config(node_modules=target), browser=False):
        raise ValueError(problem)
    return f'provisioned {target} from {source} (hard links; undo: move {target} aside)'


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--donor', required=True, help='a checkout whose node_modules already serves shots')
    p.add_argument('--root', default=str(ROOT), help=argparse.SUPPRESS)  # tests only; default = this checkout
    a = p.parse_args(argv)
    try:
        print(provision(a.root, a.donor))
        return 0
    except (OSError, ValueError) as exc:
        print(f'provision_shots: refused: {exc}', file=sys.stderr)
        return 3


if __name__ == '__main__':
    sys.exit(main())
