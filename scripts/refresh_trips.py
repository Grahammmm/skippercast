#!/usr/bin/env python3
"""Put newly confirmed wind and seas into the last published forecast of every region, and nothing else.

    SKIPPERCAST_FORECAST_ROOT=<tiles> python scripts/refresh_trips.py --since <ISO time> --output <folder> --previous-root <release>

Only models whose provider answered at or after --since are sampled, from the local tiles. A region without a confirmed
wind and wave model, or without an earlier forecast for the same points, gets no file, so its last one stays. Exits 1 when
that is so for every region. Used by scripts/trips_first.sh.
"""
import argparse
from datetime import datetime, timezone
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from skippercast.forecast.local import confirmed_since  # noqa: E402
from skippercast.pipeline.intelligence import with_confirmed_models  # noqa: E402
from skippercast.platform.contracts import REPO, atomic_json, load_region, read_json  # noqa: E402


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--since', type=datetime.fromisoformat, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--previous-root', type=Path, required=True)
    args = parser.parse_args(argv)
    now, confirmed, done, kept = datetime.now(timezone.utc), confirmed_since(args.since), 0, 0
    print(f'Confirmed since {args.since.isoformat()}: {", ".join(confirmed) or "no model"}')
    for path in sorted((REPO / 'regions').glob('*/region.json')):
        ident = path.parent.name
        try:
            region = load_region(ident)
            if region['status'] == 'draft':
                continue
            name = Path('regions') / ident / 'intelligence.json'
            data = with_confirmed_models(region, read_json(args.previous_root / name), confirmed, now)
            atomic_json(args.output / name, data, kind='intelligence-feed')
            done += 1
        except Exception as error:  # one region's failure must not hold back the others
            kept += 1
            print(f'::warning title=Region {ident} keeps its last forecast::{type(error).__name__}: {str(error)[:300]}')
    print(f'Trip forecasts: {done} regions new, {kept} kept')
    return 0 if done else 1


if __name__ == '__main__':
    sys.exit(main())
