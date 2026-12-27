"""Compare persisted AIS coverage over the same UTC window; output counts only.

``--go-no-go`` adds a verdict for replacing aisstream with Open Waters: of the vessels aisstream heard, how many Open
Waters also heard on a source that outlives the switch. Two of its sources end on January 1, 2027: aisstream, and AISHub,
whose new terms forbid passing its positions on (https://openwaters.io/updates/ais-coverage-is-changing/, read
2026-12-22), so a vessel heard only through either does not count (``ENDING``). Watched fleet boats (the ``positions``
table) are measured apart from all vessels, so harbour traffic cannot hide missing boats; so is each port's geofence.

- ``INSUFFICIENT``: the window cannot decide (short, old, still open, few vessels, aisstream itself missing or thin), or
  the feed-stop alert test is not shown.
- ``NO-GO``: Open Waters was missing or thin for hours, or heard too small a share of the fleet, of all vessels or at a port.
- ``GO``: neither. It says the feed is good enough, not that the processor can read it.

A feed counts as heard in an hour only when it heard enough vessels in it: at least ``MIN_HOUR_VESSELS`` and a quarter of
the other feed's for aisstream, at least half of aisstream's for Open Waters. One vessel cannot keep a dead feed alive.
AGE-5531 sets the 90% share, the 24 hours and the two-hour feed-stop test; the other marks are proposals.
Exit status: 0 GO, 3 NO-GO, 4 INSUFFICIENT; 2 for a wrong command, such as a data root with no AIS store in it.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import time
from typing import Iterable

from .listener import Geofence
from .store import AisStore, OpenWatersStore, POSITION_TABLES


ENDING = ("aisstream", "aishub")   # Open Waters sources that stop on January 1, 2027


def _counts(feed: str, source: str) -> bool:
    """Whether a stored position is evidence for its feed: Open Waters positions from an ending source are not."""
    # aiscast's peer relay preserves the source kind and adds ':<peer name>'.
    kind = source.partition(":")[0]
    return kind == "aisstream" if feed == "aisstream" else kind.strip().casefold() not in ENDING


def compare(store: AisStore, start_ms: int, end_ms: int) -> dict:
    result = {}
    for label, data in (("aisstream", store), ("open-waters", OpenWatersStore(store))):
        vessels = set()
        positions = 0
        for table in POSITION_TABLES:
            for position in data.read_positions(start_ms, end_ms, table=table):
                if not _counts(label, position.source):
                    continue
                positions += 1
                vessels.add(position.mmsi)
        result[label] = {"positions": positions, "vessels": len(vessels)}
    return result


HOUR_MS = 3_600_000
SETTLE_MS = 600_000     # Open Waters runs about 1.5 minutes behind and the listener writes in batches
MIN_HOURS = 24          # a full day, so each harbour's morning and evening traffic is in it
MAX_AGE_HOURS = 2       # an older window says nothing about the feeds now
MIN_VESSELS = 20        # fewer than this and a share says little
MIN_FLEET = 10
MIN_PORT_VESSELS = 3
MIN_HOUR_VESSELS = 3
MIN_HOURS_HEARD = 0.9   # of the window's hours, for either feed
MAX_SILENT_HOURS = 2
MIN_SHARE = 0.9         # AGE-5531 check 3; not an option, so a GO always means it
MIN_PORT_SHARE = 0.5
ALERT_HOURS = (2, 4)    # the alert opens after two hours without a message; the processor and the monitor add their delay
EXIT = {"GO": 0, "NO-GO": 3, "INSUFFICIENT": 4}
FEEDS = {"aisstream": "aisstream", "open-waters": "Open Waters"}


def _positions(store: AisStore, start_ms: int, end_ms: int):
    """Every stored position as ``(feed, table, position)``; an Open Waters report from an ending source has no feed."""
    for feed, data in (("aisstream", store), ("open-waters", OpenWatersStore(store))):
        for table in POSITION_TABLES:
            for position in data.read_positions(start_ms, end_ms, table=table):
                yield (feed if _counts(feed, position.source) else None), table, position


def _longest(flags: Iterable[bool]) -> int:
    best = run = 0
    for flag in flags:
        run = run + 1 if flag else 0
        best = max(best, run)
    return best


def _silence(name: str, times: set, usable: list[bool], start_ms: int, end_ms: int) -> list[str]:
    """Why a feed was not alive through the window; ``usable`` has one entry per whole hour, the newest first."""
    reasons = []
    if sum(usable) / max(1, len(usable)) < MIN_HOURS_HEARD:
        reasons.append(f"{name} was heard in {sum(usable)} of {len(usable)} hours")
    marks = [start_ms, *sorted(times), end_ms]
    silent = max(after - before for before, after in zip(marks, marks[1:])) / HOUR_MS
    if silent > MAX_SILENT_HOURS or _longest(not hour for hour in usable) > MAX_SILENT_HOURS:
        reasons.append(f"{name} was silent or nearly silent for more than {MAX_SILENT_HOURS} hours in a row")
    if not any(usable[:1]):
        reasons.append(f"{name} was silent or nearly silent in the last hour")
    return reasons


def _alert_test(store: AisStore, stopped_ms: int | None, seen_ms: int | None, now_ms: int) -> list[str]:
    """Why the deliberate feed stop does not show that the health alert works; empty when it does."""
    if stopped_ms is None or seen_ms is None:
        return ["the two-hour feed-stop alert test is not recorded"]
    low, high = ALERT_HOURS
    if seen_ms > now_ms or not low * HOUR_MS <= seen_ms - stopped_ms <= high * HOUR_MS:
        return [f"feed-stop test: the alert must open {low} to {high} hours after the stop"]
    times = [position.ts for _, _, position in _positions(store, stopped_ms - HOUR_MS, seen_ms)]
    reasons = []
    if not any(ts < stopped_ms for ts in times):
        reasons.append("feed-stop test: nothing was heard in the hour before the stop")
    if any(ts >= stopped_ms + SETTLE_MS for ts in times):
        reasons.append("feed-stop test: positions kept arriving after the stop")
    return reasons


def assess(store: AisStore, start_ms: int, end_ms: int, ports: Iterable[tuple[str, Geofence]] = (), *, now_ms: int,
           min_port_share: float = MIN_PORT_SHARE, alert_stopped_ms: int | None = None, alert_seen_ms: int | None = None) -> dict:
    """The verdict, its reasons and the counts behind it. No MMSI, position or vessel name is returned."""
    ports = tuple(ports)
    window = max(1, (end_ms - start_ms) // HOUR_MS)
    vessels: dict[str, set] = {feed: set() for feed in FEEDS}
    times: dict[str, set] = {feed: set() for feed in FEEDS}
    hourly: dict[str, list[set]] = {feed: [set() for _ in range(window)] for feed in FEEDS}   # the newest hour first
    at_port: dict[str, dict[str, set]] = {feed: {name: set() for name, _ in ports} for feed in FEEDS}
    fleet: set[int] = set()
    for feed, table, position in _positions(store, start_ms, end_ms):
        if feed is None:
            continue
        vessels[feed].add(position.mmsi)
        times[feed].add(position.ts)
        hour = (end_ms - 1 - position.ts) // HOUR_MS
        if hour < window:
            hourly[feed][hour].add(position.mmsi)
        if feed == "aisstream" and table == "positions":
            fleet.add(position.mmsi)
        for name, fence in ports:
            if fence.contains(position.lat, position.lon):
                at_port[feed][name].add(position.mmsi)
    old, new = vessels["aisstream"], vessels["open-waters"]
    pairs = list(zip(hourly["aisstream"], hourly["open-waters"]))
    usable = {"aisstream": [len(a) >= max(MIN_HOUR_VESSELS, len(o) / 4) for a, o in pairs],
              "open-waters": [bool(o) and (len(a) < MIN_HOUR_VESSELS or len(a & o) >= len(a) / 2) for a, o in pairs]}
    silence = {feed: _silence(name, times[feed], usable[feed], start_ms, end_ms) for feed, name in FEEDS.items()}
    by_port = {}
    for name, _ in ports:
        heard, also = at_port["aisstream"][name], at_port["aisstream"][name] & at_port["open-waters"][name]
        if heard:
            by_port[name] = {"aisstream": len(heard), "also_open_waters": len(also),
                             "fleet_aisstream": len(heard & fleet), "fleet_also_open_waters": len(also & fleet)}

    thin = []
    if end_ms - start_ms < MIN_HOURS * HOUR_MS:
        thin.append(f"the window is under {MIN_HOURS} hours")
    if end_ms > now_ms - SETTLE_MS:
        thin.append(f"the window must end at least {SETTLE_MS // 60_000} minutes ago, so late positions are stored")
    if end_ms < now_ms - MAX_AGE_HOURS * HOUR_MS:
        thin.append(f"the window ended more than {MAX_AGE_HOURS} hours ago")
    if len(old) < MIN_VESSELS:
        thin.append(f"aisstream heard {len(old)} vessels; at least {MIN_VESSELS} are needed")
    if len(fleet) < MIN_FLEET:
        thin.append(f"aisstream heard {len(fleet)} fleet boats; at least {MIN_FLEET} are needed")
    thin += silence["aisstream"]
    bad = list(silence["open-waters"])
    for label, group in (("fleet boats", fleet), ("vessels", old)):
        if group and len(group & new) / len(group) < MIN_SHARE:
            bad.append(f"Open Waters heard {len(group & new)} of aisstream's {len(group)} {label}; {MIN_SHARE:.0%} is needed")
    for name, row in sorted(by_port.items()):
        for label, prefix in (("fleet boats", "fleet_"), ("vessels", "")):
            heard, also = row[prefix + "aisstream"], row[prefix + "also_open_waters"]
            if heard >= MIN_PORT_VESSELS and also / heard < min_port_share:
                bad.append(f"{name}: Open Waters heard {also} of {heard} {label}; {min_port_share:.0%} is needed")
    untested = _alert_test(store, alert_stopped_ms, alert_seen_ms, now_ms)
    verdict = "INSUFFICIENT" if thin else "NO-GO" if bad else "INSUFFICIENT" if untested else "GO"
    return {"verdict": verdict, "reasons": thin + bad + untested, "hours": window,
            "fleet": {"aisstream": len(fleet), "also_open_waters": len(fleet & new)},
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
    parser.add_argument("--min-port-share", type=_share, default=MIN_PORT_SHARE, help="share of aisstream's vessels needed at each port")
    parser.add_argument("--alert-stopped-ms", type=int, help="feed-stop test: when both feeds were stopped")
    parser.add_argument("--alert-seen-ms", type=int, help="feed-stop test: when the fleet-ais-stale issue opened")
    args = parser.parse_args(argv)
    if args.start_ms >= args.end_ms:
        parser.error("--start-ms must precede --end-ms")
    if args.go_no_go:
        from ..config import load_region
        ports = [(port.id, Geofence(tuple((p[0], p[1]) for p in port.geofence))) for port in load_region(args.region).ports]
        store = AisStore.for_region(args.region, args.var)
        if not store.raw_dir.is_dir():
            parser.error(f"no AIS store at {store.root}; pass --var with the listener's fleet data root")
        result = assess(store, args.start_ms, args.end_ms, ports, now_ms=int(time.time() * 1000),
                        min_port_share=args.min_port_share, alert_stopped_ms=args.alert_stopped_ms, alert_seen_ms=args.alert_seen_ms)
        print(json.dumps(result, indent=2, sort_keys=True))
        return EXIT[result["verdict"]]
    print(json.dumps(compare(AisStore.for_region(args.region, args.var), args.start_ms, args.end_ms), sort_keys=True))
    return 0
