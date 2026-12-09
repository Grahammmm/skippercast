"""``python -m skippercast.fleet.catch_truth collect``: dated catch outcomes for Fish Brain (private, AGE-2171).

Reads the publisher's daily dock totals (``grounds.counts``: robots-checked, at least ``--interval`` seconds
between requests, conditional-GET cache) and keeps, in a private store inside ``~/.local/share`` and
outside any checkout or synced folder (``$SKIPPERCAST_CATCH_DIR``, default ``~/.local/share/skippercast/catch``; 0700
directories, 0600 files, the HTTP cache included):

- ``sfr/days/<YYYY>/<YYYY-MM-DD>.json``: one file per day with its status (ok | not-published | failed) and
  its outcome rows. A file is rewritten only when its content changes, so re-running a window is idempotent
  and ``as_of`` stays the time this version of the day was first read. A failed or not-published read never
  replaces a day already stored as ok.
- ``outcomes-v1.jsonl``: every stored ok day's rows, by date, rebuilt from the day files.

One row per reported trip: date, port (the region config's port id for the city, else the city's slug,
flagged ``not-region-port``),
landing, boat page, trip type (raw and a coarse class), ``boats`` (1), anglers, species counts split
``released`` (marked Released by the landing) and ``kept_or_unspecified`` (everything else: never a verified
retained count), source, ``as_of`` and the response's Date, a dedup ``key`` and quality ``flags``. v1 keeps
that reported split; the retained-vs-reported endpoint decision (AGE-595) reads it and is versioned separately.

Standard output is a counts-only summary (no boat or landing names). Rows are private: never committed,
mirrored, uploaded or republished.
"""
from __future__ import annotations

import argparse
from collections import Counter
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import stat
import sys
from typing import Any, Callable, Iterable

from .. import http
from ..paths import repo_root
from .grounds import counts, match
from .grounds.__main__ import _private_dir, robots_policy, write_private

SOURCE = "sfr"
SCHEMA = 1
MIN_INTERVAL = 10.0  # seconds between publisher requests, never less
OUTCOMES = f"outcomes-v{SCHEMA}.jsonl"
PortOf = Callable[[str | None], "str | None"]  # publisher city -> region port id (None: not a region port)
GENERIC = frozenset({"rockfish", "rockcod", "rock cod", "bottomfish", "bottom fish", "groundfish", "perch",
                     "misc", "misc fish", "miscellaneous"})  # group labels, not one species
_HALF = re.compile(r"^(1/2|1/4|half)\b|^[1-6] hour\b", re.I)
_THREE_QUARTER = re.compile(r"^3/4\b|^[7-9] hour\b", re.I)
_FULL = re.compile(r"^full\b|^1[0-2] hour\b", re.I)
_DAYS = re.compile(r"^(?:extended\s+)?(\d+(?:\.\d+)?)\s+day\b", re.I)


def default_root(environ: dict[str, str] | None = None) -> Path:
    configured = (os.environ if environ is None else environ).get("SKIPPERCAST_CATCH_DIR", "").strip()
    return Path(configured).expanduser() if configured else Path.home() / ".local" / "share" / "skippercast" / "catch"


def trip_class(trip_type: str | None) -> str:
    """``"3/4 Day Trip"`` -> ``three-quarter``; half | three-quarter | full | multi | other."""
    text = " ".join((trip_type or "").split())
    if re.match(r"overnight\b", text, re.I):
        return "multi"
    days = _DAYS.match(text)
    if days:
        return "multi" if float(days[1]) > 1 else "full"
    for name, pattern in (("half", _HALF), ("three-quarter", _THREE_QUARTER), ("full", _FULL)):
        if pattern.match(text):
            return name
    return "other"


def _slug(text: str | None) -> str | None:
    slug = re.sub(r"[^a-z0-9]+", "-", (text or "").lower()).strip("-")
    return slug or None


def outcome(row: counts.BoatDay, as_of: str, http_date: str | None, port: str | None) -> dict[str, Any]:
    """One trip row -> its private outcome row (without the dedup ``key``, set per day by ``outcomes``)."""
    kept: Counter[str] = Counter()
    released: Counter[str] = Counter()
    for item in row.catches:
        (released if item.released else kept)[item.species] += item.count
    flags = []
    if row.anglers is None:
        flags.append("no-anglers")
    if not row.boat:
        flags.append("no-boat")
    if row.catch_status != "ok":
        flags.append(f"catch-{row.catch_status}")
    if any(item.species.lower() in GENERIC for item in row.catches):
        flags.append("generic-label")
    if not row.state:
        flags.append("no-state")
    if row.trip_type is None:
        flags.append("no-trip-type")
    return {"v": SCHEMA, "date": row.date, "source": SOURCE, "as_of": as_of, "http_date": http_date,
            "region": row.region, "port": port, "city": row.city, "state": row.state,
            "landing": row.landing, "landing_slug": row.landing_slug, "boat_slug": row.boat_slug,
            "trip_type": row.trip_type, "trip_class": trip_class(row.trip_type), "boats": 1, "anglers": row.anglers,
            "kept_or_unspecified": dict(sorted(kept.items())), "released": dict(sorted(released.items())),
            "catch_status": row.catch_status, "flags": flags}


def outcomes(rows: Iterable[counts.BoatDay], as_of: str, http_date: str | None,
             port_of: PortOf) -> tuple[list[dict[str, Any]], int]:
    """A day's trip rows -> outcome rows with a stable dedup ``key`` and the number of exact repeats dropped.

    A row printed twice with the same content is one trip. Two different rows sharing date, landing, boat
    and trip type (two half-day trips) are both kept: the second gets ``#2`` in its key and a ``repeat-key``
    flag."""
    seen: set[str] = set()
    used: Counter[str] = Counter()
    out, dropped = [], 0
    for row in rows:
        region_port = port_of(row.city)
        doc = outcome(row, as_of, http_date, region_port or match.port_id(row.city))
        if not region_port:  # another state's port, an inland city or a misspelt one: kept, never a region port
            doc["flags"].append("not-region-port")
        content = json.dumps({k: v for k, v in doc.items() if k not in ("as_of", "http_date")}, sort_keys=True)
        if content in seen:
            dropped += 1
            continue
        seen.add(content)
        base = ":".join((SOURCE, row.date, row.landing_slug or "-", row.boat_slug or _slug(row.boat) or "-",
                         _slug(row.trip_type) or "-"))
        used[base] += 1
        doc["key"] = base if used[base] == 1 else f"{base}#{used[base]}"
        if used[base] > 1:
            doc["flags"] = [*doc["flags"], "repeat-key"]
        out.append(doc)
    return out, dropped


def _stable(doc: dict[str, Any]) -> str:
    """The day's content without read times, to decide whether a stored day changed."""
    rows = [{k: v for k, v in r.items() if k not in ("as_of", "http_date")} for r in doc.get("rows", [])]
    return json.dumps({**{k: v for k, v in doc.items() if k not in ("fetched_at", "http_date", "from_cache")},
                       "rows": rows}, sort_keys=True)


def day_path(root: Path, day: str) -> Path:
    return root / SOURCE / "days" / day[:4] / f"{day}.json"


def store_day(root: Path, result: counts.DayResult, fetched_at: str, port_of: PortOf) -> str:
    """Write one day's file unless nothing changed; returns written | unchanged | kept-ok."""
    path = day_path(root, result.date)
    old = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else None
    if old and old.get("status") == "ok" and result.status != "ok":
        return "kept-ok"
    rows, dropped = outcomes(result.rows, fetched_at, result.http_date, port_of)
    doc = {"schema": f"catch-day/{SCHEMA}", "source": SOURCE, "date": result.date, "url": result.url,
           "status": result.status, "error": result.error, "fetched_at": fetched_at, "http_date": result.http_date,
           "duplicates_dropped": dropped, "rows": rows}
    if old and _stable(old) == _stable(doc):
        return "unchanged"
    _private_dir(path.parent.parent.parent)
    _private_dir(path.parent.parent)
    write_private(_private_dir(path.parent) / path.name, json.dumps(doc, indent=1, sort_keys=True) + "\n")
    return "written"


def rebuild(root: Path) -> dict[str, Any]:
    """Rebuild ``outcomes-v1.jsonl`` from every stored day; returns counts-only store statistics, including
    per port the eligible days (at least one trip with anglers and a readable count)."""
    status: Counter[str] = Counter()
    lines: list[str] = []
    eligible: dict[str, set[str]] = {}
    for path in sorted((root / SOURCE / "days").glob("*/*.json")):
        doc = json.loads(path.read_text(encoding="utf-8"))
        status[doc["status"]] += 1
        if doc["status"] != "ok":
            continue
        for row in doc["rows"]:
            lines.append(json.dumps(row, sort_keys=True) + "\n")
            if row["port"] and row["catch_status"] == "ok" and row["anglers"]:
                eligible.setdefault(row["port"], set()).add(row["date"])
    text = "".join(lines)
    target = root / OUTCOMES
    if not target.is_file() or target.read_text(encoding="utf-8") != text:
        write_private(target, text)
    return {"days": dict(sorted(status.items())), "rows": len(lines),
            "eligible_days": {port: {"days": len(days), "first": min(days), "last": max(days)}
                              for port, days in sorted(eligible.items())}}


def data_home() -> Path:
    """``~/.local/share``. Deliberately not ``$XDG_DATA_HOME``: a configured data home may point into a mirrored
    or backed-up directory, so the private store never follows it."""
    return Path.home() / ".local" / "share"


# A directory holding one of these is a checkout or a synced/mirrored folder: private rows never go below it.
MIRROR_MARKERS = (".git", ".hg", ".svn", ".stfolder", ".dropbox", ".dropbox.cache", ".sync", ".nextcloudsync.log",
                  ".owncloudsync.log", ".rclone-mirror")


def _device(path: Path) -> int:
    """The filesystem of ``path``, or of its nearest existing parent (nothing is created to find out)."""
    for candidate in (path, *path.parents):
        if candidate.exists():
            return candidate.stat().st_dev
    return -1


def check_root(root: Path, home: Path | None = None) -> Path:
    """The store must sit inside ``~/.local/share`` (never a configured ``$XDG_DATA_HOME``), on the data home's
    own filesystem (not a mounted backup or share), outside every checkout and synced folder (no
    ``MIRROR_MARKERS`` entry in it or above it, not this repository), on a filesystem that keeps 0700 (so not an
    exFAT/FAT backup drive). Checked before anything is created, so a refused path receives nothing."""
    root = root.expanduser().resolve()
    home = (home or data_home()).expanduser().resolve()
    if home not in root.parents:
        raise SystemExit(f"catch store {root} is outside the private data home {home}")
    checkout = repo_root().resolve()
    if root == checkout or checkout in root.parents:
        raise SystemExit(f"catch store {root} is inside the repository checkout; use a private path outside it")
    for parent in (root, *root.parents):
        marker = next((m for m in MIRROR_MARKERS if (parent / m).exists()), None)
        if marker:
            raise SystemExit(f"catch store {root} is inside {parent}, a checkout or mirrored folder ({marker}); "
                             "use a private path outside it")
    if _device(root) != _device(home):
        raise SystemExit(f"catch store {root} is on another filesystem than the data home {home} (a mount)")
    _private_dir(root)
    if stat.S_IMODE(root.stat().st_mode) != 0o700:
        raise SystemExit(f"catch store {root} does not keep 0700 permissions (not a private POSIX filesystem)")
    return root


def interval_seconds(value: str | float) -> float:
    """``--interval``: seconds between publisher requests, at least ``MIN_INTERVAL`` and finite."""
    try:
        seconds = float(value)
    except (TypeError, ValueError):
        raise argparse.ArgumentTypeError(f"not a number: {value!r}") from None
    if not math.isfinite(seconds) or seconds < MIN_INTERVAL:
        raise argparse.ArgumentTypeError(f"must be a finite number of seconds >= {MIN_INTERVAL:g}, got {value!r}")
    return seconds


def session_for(root: Path, interval: float = MIN_INTERVAL) -> http.Session:
    """The publisher session: its host only at the checked interval, cache inside the private store."""
    return http.Session(extra_hosts=[counts.HOST], min_interval={counts.HOST: interval_seconds(interval)},
                        cache=_private_dir(root / "http-cache"))


def region_port_of(region: Any) -> PortOf:
    """City -> region port id: the one port with that place in its name, else a port whose id is the city's
    slug (a city in two port names, or a port named after its harbor); None only for a city of no region port."""
    from .adapters.teck_reports import match_port

    ids = {p.id for p in region.ports}

    def port_of(city: str | None) -> str | None:
        slug = match.port_id(city)
        return match_port(region, city) or (slug if slug in ids else None)
    return port_of


def run_collect(args: argparse.Namespace, get: Callable[[str], http.Response], root: Path,
                region_port: PortOf | None = None, now: Callable[[], str] | None = None) -> dict[str, Any]:
    dates = counts.days(args.start, args.end)
    can_fetch = robots_policy(get)
    if not can_fetch(counts.day_url(dates[0])):
        return {"status": "refused", "reason": "robots.txt disallows the count pages"}
    if region_port is None:
        from .config import load_region
        region_port = region_port_of(load_region(args.region))
    now = now or (lambda: datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))
    writes: Counter[str] = Counter()
    results = counts.collect(dates, get, can_fetch)
    for result in results:
        writes[store_day(root, result, now(), region_port)] += 1
    window = Counter(r.status for r in results)
    return {"status": "ok" if any(r.status != "failed" for r in results) else "failed",
            "window": {"start": dates[0], "end": dates[-1], "days": len(dates),
                       **{s: window.get(s, 0) for s in ("ok", "not-published", "failed")},
                       "trips": sum(len(r.rows) for r in results)},
            "store_writes": dict(sorted(writes.items())), "store": rebuild(root)}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m skippercast.fleet.catch_truth")
    sub = parser.add_subparsers(dest="command", required=True)
    c = sub.add_parser("collect", help="read dock totals for a window (at most 62 days) into the private store")
    c.add_argument("--start", required=True)
    c.add_argument("--end", required=True)
    c.add_argument("--region", required=True, help="fleet region id whose ports name the cities (regions/<id>/fleet.json)")
    c.add_argument("--root", help="private store (default $SKIPPERCAST_CATCH_DIR or ~/.local/share/skippercast/catch)")
    c.add_argument("--interval", type=interval_seconds, default=MIN_INTERVAL,
                   help=f"seconds between requests to the publisher (at least {MIN_INTERVAL:g})")
    sub.add_parser("rebuild", help="rebuild outcomes-v1.jsonl from the stored days (no network)").add_argument(
        "--root", help="private store (default as for collect)")
    args = parser.parse_args(argv)
    root = check_root(Path(args.root) if args.root else default_root())
    if args.command == "rebuild":
        print(json.dumps({"status": "ok", "store": rebuild(root)}, indent=2, sort_keys=True))
        return 0
    summary = run_collect(args, session_for(root, args.interval).get, root)
    print(json.dumps(summary, indent=2, sort_keys=True))
    return 0 if summary.get("status") == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())
