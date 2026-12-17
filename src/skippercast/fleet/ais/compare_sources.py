"""Compare persisted AIS coverage over the same UTC window; output counts only."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

from .store import AisStore, OpenWatersStore, POSITION_TABLES


def _is_aisstream(source: str) -> bool:
    # aiscast's peer relay preserves the source kind and adds ':<peer name>'.
    return source.partition(":")[0] == "aisstream"


def compare(store: AisStore, start_ms: int, end_ms: int) -> dict:
    result = {}
    for label, data in (("aisstream", store), ("open-waters", OpenWatersStore(store))):
        vessels = set()
        positions = 0
        for table in POSITION_TABLES:
            for position in data.read_positions(start_ms, end_ms, table=table):
                if _is_aisstream(position.source) != (label == "aisstream"):
                    continue
                positions += 1
                vessels.add(position.mmsi)
        result[label] = {"positions": positions, "vessels": len(vessels)}
    return result


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--region", required=True)
    parser.add_argument("--var", type=Path, help="fleet data root (defaults to the listener's)")
    parser.add_argument("--start-ms", type=int, required=True, help="UTC epoch milliseconds, inclusive")
    parser.add_argument("--end-ms", type=int, required=True, help="UTC epoch milliseconds, exclusive")
    args = parser.parse_args(argv)
    if args.start_ms >= args.end_ms:
        parser.error("--start-ms must precede --end-ms")
    print(json.dumps(compare(AisStore.for_region(args.region, args.var), args.start_ms, args.end_ms), sort_keys=True))
    return 0
