#!/usr/bin/env python3
"""Read a region's stage declaration from the checkout containing this script."""
import argparse
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
if __name__ == '__main__':
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(ROOT / 'src'))

from skippercast.relief import stage_regions  # noqa: E402


def main(argv=None, *, trusted_root=ROOT):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('region')
    args = parser.parse_args(argv)
    try:
        facts = stage_regions.read(args.region, trusted_root)
        if facts is None:
            raise ValueError('no stage declaration for this region on the trusted checkout')
    except (ValueError, OSError, RecursionError) as exc:
        parser.error(str(exc))
    print(f'group={facts.group} contours={facts.contours}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
