"""Run one disjoint range of the broad Node suite, with the usual Node runner."""
import argparse
from bisect import bisect_right
import os
from pathlib import Path

# Node sorts its inputs. Start the long plan-renewal and trip-safety files
# immediately, and leave the shorter S-to-trip range with the other 3.13 work.
# Boundaries follow run 52194140740. New files fall into exactly one range.
CUTS = ('test_fleet', 'test_plan_renewal', 'test_s', 'test_trip_safety_moment')
SHARDS = ('early', 'fleet', 'plan', 'main', 'trip')
CONTRAST = 'test_contrast_ci_adoption.mjs'  # separate, pinned CI step


def files_for(shard, directory=Path('tests')):
    return sorted(path for path in directory.glob('test_*.mjs')
                  if path.name != CONTRAST and SHARDS[bisect_right(CUTS, path.name)] == shard)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('shard', choices=SHARDS)
    shard = parser.parse_args().shard
    files = files_for(shard)
    if not files:
        parser.error(f'empty Node shard: {shard}')
    print(f'Node shard {shard}: {len(files)} files', flush=True)
    os.execvp('node', ['node', '--test', *files])
