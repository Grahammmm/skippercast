"""Compare persisted AIS coverage over the same UTC window; output counts only.

``--go-no-go`` adds a verdict for replacing aisstream with Open Waters: of the vessels aisstream heard, how many Open
Waters also heard without relaying aisstream (that relay ends with aisstream), overall and inside each port's geofence.

- ``INSUFFICIENT``: the window is short, aisstream heard few vessels, or aisstream itself was missing for hours.
- ``NO-GO``: Open Waters was missing for hours, or heard too small a share, overall or at a port.
- ``GO``: neither. It says the feed is good enough, not that the processor can read it.

The shares are proposed defaults for the owner to confirm. Exit status: 0 GO, 3 NO-GO, 4 INSUFFICIENT.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Iterable

from .listener import Geofence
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


HOUR_MS = 3_600_000
MIN_HOURS = 24          # a full day, so each harbour's morning and evening traffic is in it
MIN_VESSELS = 20        # fewer than this and a share says little
MIN_PORT_VESSELS = 3
MIN_HOURS_HEARD = 0.9   # of the window's hours, for either feed
MIN_SHARE = 0.8
MIN_PORT_SHARE = 0.5
EXIT = {"GO": 0, "NO-GO": 3, "INSUFFICIENT": 4}


def assess(store: AisStore, start_ms: int, end_ms: int, ports: Iterable[tuple[str, Geofence]] = (), *,
           min_share: float = MIN_SHARE, min_port_share: float = MIN_PORT_SHARE) -> dict:
    """The verdict, its reasons and the counts behind it. No MMSI, position or vessel name is returned."""
    ports = tuple(ports)
    vessels: dict[str, set] = {"aisstream": set(), "open-waters": set()}
    hours: dict[str, set] = {"aisstream": set(), "open-waters": set()}
    at_port: dict[str, dict[str, set]] = {feed: {name: set() for name, _ in ports} for feed in vessels}
    for feed, data in (("aisstream", store), ("open-waters", OpenWatersStore(store))):
        for table in POSITION_TABLES:
            for position in data.read_positions(start_ms, end_ms, table=table):
                if _is_aisstream(position.source) != (feed == "aisstream"):
                    continue
                vessels[feed].add(position.mmsi)
                hours[feed].add((position.ts - start_ms) // HOUR_MS)
                for name, fence in ports:
                    if fence.contains(position.lat, position.lon):
                        at_port[feed][name].add(position.mmsi)
    window = max(1, -(-(end_ms - start_ms) // HOUR_MS))
    heard = {feed: len(found) / window for feed, found in hours.items()}
    old, new = vessels["aisstream"], vessels["open-waters"]
    by_port = {name: {"aisstream": len(at_port["aisstream"][name]),
                      "also_open_waters": len(at_port["aisstream"][name] & at_port["open-waters"][name])}
               for name, _ in ports if at_port["aisstream"][name]}

    thin = []
    if end_ms - start_ms < MIN_HOURS * HOUR_MS:
        thin.append(f"the window is under {MIN_HOURS} hours")
    if len(old) < MIN_VESSELS:
        thin.append(f"aisstream heard {len(old)} vessels; at least {MIN_VESSELS} are needed")
    if heard["aisstream"] < MIN_HOURS_HEARD:
        thin.append(f"aisstream was heard in {len(hours['aisstream'])} of {window} hours")
    bad = []
    if heard["open-waters"] < MIN_HOURS_HEARD:
        bad.append(f"Open Waters was heard in {len(hours['open-waters'])} of {window} hours")
    if old and len(old & new) / len(old) < min_share:
        bad.append(f"Open Waters heard {len(old & new)} of aisstream's {len(old)} vessels; {min_share:.0%} is needed")
    bad += [f"{name}: Open Waters heard {row['also_open_waters']} of {row['aisstream']} vessels; {min_port_share:.0%} is needed"
            for name, row in sorted(by_port.items())
            if row["aisstream"] >= MIN_PORT_VESSELS and row["also_open_waters"] / row["aisstream"] < min_port_share]
    verdict = "INSUFFICIENT" if thin else "NO-GO" if bad else "GO"
    return {"verdict": verdict, "reasons": thin + bad, "hours": window,
            "vessels": {"aisstream": len(old), "open_waters": len(new), "both": len(old & new)}, "ports": by_port}


def _share(value: str) -> float:
    share = float(value)
    if not 0 < share <= 1:
        raise argparse.ArgumentTypeError("must be above 0 and at most 1")
    return share


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--region", required=True)
    parser.add_argument("--var", type=Path, help="fleet data root (defaults to the listener's)")
    parser.add_argument("--start-ms", type=int, required=True, help="UTC epoch milliseconds, inclusive")
    parser.add_argument("--end-ms", type=int, required=True, help="UTC epoch milliseconds, exclusive")
    parser.add_argument("--go-no-go", action="store_true", help="print the cutover verdict instead of the plain counts")
    parser.add_argument("--min-share", type=_share, default=MIN_SHARE, help="share of aisstream's vessels needed overall")
    parser.add_argument("--min-port-share", type=_share, default=MIN_PORT_SHARE, help="the same at each port")
    args = parser.parse_args(argv)
    if args.start_ms >= args.end_ms:
        parser.error("--start-ms must precede --end-ms")
    if args.go_no_go:
        from ..config import load_region
        ports = [(port.id, Geofence(tuple((p[0], p[1]) for p in port.geofence))) for port in load_region(args.region).ports]
        result = assess(AisStore.for_region(args.region, args.var), args.start_ms, args.end_ms, ports,
                        min_share=args.min_share, min_port_share=args.min_port_share)
        print(json.dumps(result, indent=2, sort_keys=True))
        return EXIT[result["verdict"]]
    print(json.dumps(compare(AisStore.for_region(args.region, args.var), args.start_ms, args.end_ms), sort_keys=True))
    return 0
