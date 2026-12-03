"""``identity import``: an agent's MMSI evidence from public AIS history, opened as ``mmsi`` reviews (#3868).

The live matcher (``match.py``) only sees what the live feed hears in the last 30
days, and the backfill reads only vessels that already have an MMSI, so a boat
that broadcasts AIS but was never heard live never gets an identity. An agent can
correlate a public history (NOAA MarineCadastre months) with the days the boat
reported a trip. This command turns that evidence into ``mmsi`` reviews; it never
sets an MMSI, writes a watch row or a fact. The reviews are decided like any other
(``set-mmsi`` or ``reject-mmsi``, by the admin or the agent review route), and a
``set-mmsi`` decision then passes the watched gate as an admin MMSI.

The file (``ais-identity-v1``, private, under ``<FLEET_VAR>``; never in git)::

    {"format": "ais-identity-v1", "region": "<region id>", "source": "marinecadastre",
     "method": "schedule-correlation", "from": "2019-01-01", "to": "2025-12-31",
     "sampled_days": 70,
     "entries": [{"vessel_id": "<32 hex>", "mmsi": "<9 digits>", "ais_name": "<broadcast name or null>",
                  "matched_days": 46, "unmatched_days": 5, "unreported_trip_days": 1, "median_trip_hours": 9.6}]}

``matched_days``: sampled days with both a trip report naming the boat and an AIS
trip of that MMSI from the boat's port; ``unmatched_days``: report days without such
a trip; ``unreported_trip_days``: AIS trip days with no report naming the boat (a
sampled report history leaves many). Each entry becomes ``review.open`` kind ``mmsi``
with fingerprint ``<vessel_id>|<mmsi>`` (the matcher's), the evidence in
``candidate_json.history`` and ``proposal_json.match_method`` ``schedule-correlation``.

Checked against the registry snapshot first, so the registry is never overridden:
an unknown or excluded vessel is an error; a vessel that already holds an MMSI, an
MMSI another vessel holds, or a pair with a decided review is skipped and counted.
Output is counts only (no vessel id, MMSI or name).
"""
from __future__ import annotations

import argparse
from datetime import date
import hashlib
import json
import math
from pathlib import Path
import re
import sys
import time
from typing import Any, Mapping

from ..config import FleetConfigError, load_region
from ..normalize import name_norm
from ..ops import review_id, validate_ops
from .events import iso_utc
from .match import OPS_PER_POST, SOURCE_URLS, _Vessel, read_snapshot
from .process import WorkerError
from .schedule import SCHEDULE
from .validate import job_worker

__all__ = ["FORMAT", "check_file", "plan", "import_identity", "main"]

FORMAT = "ais-identity-v1"
SOURCES = ("marinecadastre",)       # public history sources this format accepts
METHODS = (SCHEDULE,)
REASON = "history-schedule"
MAX_ENTRIES = 200
READ_ERROR = "the evidence file cannot be read"   # fixed text: the path itself may identify a boat
TOP = {"format", "region", "source", "method", "from", "to", "sampled_days", "entries"}
ENTRY = {"vessel_id", "mmsi", "ais_name", "matched_days", "unmatched_days", "unreported_trip_days", "median_trip_hours"}
HEX32 = re.compile(r"^[0-9a-f]{32}$")
MMSI = re.compile(r"^[1-9]\d{8}$")


def _count(value: Any, low: int = 0, high: int = 100_000) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and low <= value <= high


def check_file(doc: Any, region_id: str) -> tuple[dict, list[str]]:
    """(the checked header and entries, every error by entry position; never an id, MMSI or name in an error)."""
    if not isinstance(doc, dict) or set(doc) != TOP:
        return {}, [f"the file must be an object with exactly: {', '.join(sorted(TOP))}"]
    errors = []
    if doc["format"] != FORMAT:
        errors.append(f"format must be {FORMAT}")
    if doc["region"] != region_id:
        errors.append("the file's region is not the run's region")
    if doc["source"] not in SOURCES:
        errors.append(f"source must be one of {', '.join(SOURCES)}")
    if doc["method"] not in METHODS:
        errors.append(f"method must be one of {', '.join(METHODS)}")
    try:
        start, end = date.fromisoformat(doc["from"]), date.fromisoformat(doc["to"])
        if end < start:
            errors.append("to must be on or after from")
    except (TypeError, ValueError):
        errors.append("from and to must be YYYY-MM-DD")
    if not _count(doc["sampled_days"], 1, 10_000):
        errors.append("sampled_days must be a whole number from 1 to 10000")
    entries = doc["entries"]
    if not isinstance(entries, list) or not 1 <= len(entries) <= MAX_ENTRIES:
        return doc, errors + [f"entries must list 1 to {MAX_ENTRIES} entries"]
    vessels, mmsis = set(), set()
    for n, entry in enumerate(entries, 1):
        where = f"entry {n}"
        if not isinstance(entry, dict) or set(entry) != ENTRY:
            errors.append(f"{where}: an object with exactly {', '.join(sorted(ENTRY))}")
            continue
        vessel_ok = isinstance(entry["vessel_id"], str) and HEX32.fullmatch(entry["vessel_id"]) is not None
        mmsi_ok = isinstance(entry["mmsi"], str) and MMSI.fullmatch(entry["mmsi"]) is not None
        if not vessel_ok:
            errors.append(f"{where}: vessel_id must be 32 lowercase hex characters")
        if not mmsi_ok:
            errors.append(f"{where}: mmsi must be 9 digits, not starting with 0")
        if entry["ais_name"] is not None and not (isinstance(entry["ais_name"], str) and 0 < len(entry["ais_name"]) <= 40):
            errors.append(f"{where}: ais_name must be null or 1 to 40 characters")
        if not _count(entry["matched_days"], 1) or not _count(entry["unmatched_days"]) or not _count(entry["unreported_trip_days"]):
            errors.append(f"{where}: matched_days (at least 1), unmatched_days and unreported_trip_days must be whole numbers")
        hours = entry["median_trip_hours"]
        if isinstance(hours, bool) or not isinstance(hours, (int, float)) or not math.isfinite(hours) \
                or not 0 < hours <= 240:
            errors.append(f"{where}: median_trip_hours must be a number above 0 and at most 240")
        if (vessel_ok and entry["vessel_id"] in vessels) or (mmsi_ok and entry["mmsi"] in mmsis):
            errors.append(f"{where}: each vessel and each MMSI at most once per file")
        if vessel_ok:                       # only checked text is hashed: a list or object here is an error, not a crash
            vessels.add(entry["vessel_id"])
        if mmsi_ok:
            mmsis.add(entry["mmsi"])
    return doc, errors


def plan(doc: Mapping, vessels: list[dict], reviews: list[dict], digest: str, now: str) -> tuple[list[dict], dict, list[str]]:
    """(``review.open`` operations, counts, errors) for a checked file against the registry snapshot."""
    fleet = {v["id"]: v for v in vessels if isinstance(v.get("id"), str)}
    held: dict[str, set[str]] = {}
    for v in fleet.values():
        if (mmsi := _Vessel(v).mmsi) is not None:
            held.setdefault(str(mmsi), set()).add(v["id"])
    decided = {r.get("id") for r in reviews}     # the snapshot's reviews are the decided and dismissed ones
    source_url = f"{SOURCE_URLS[doc['source']]}#{FORMAT}-{digest[:12]}"
    ops, errors = [], []
    counts = {"entries": len(doc["entries"]), "proposed": 0,
              "skipped": {"vessel-has-mmsi": 0, "mmsi-held-by-another-vessel": 0, "decided-review": 0}}
    for n, entry in enumerate(doc["entries"], 1):
        row = fleet.get(entry["vessel_id"])
        if row is None or row.get("status") == "excluded":
            errors.append(f"entry {n}: not a vessel of the region's registry" if row is None
                          else f"entry {n}: the vessel is excluded")
            continue
        vessel, mmsi = _Vessel(row), entry["mmsi"]
        if vessel.mmsi is not None:
            counts["skipped"]["vessel-has-mmsi"] += 1       # the registry is never overridden
        elif held.get(mmsi, set()) - {vessel.id}:
            counts["skipped"]["mmsi-held-by-another-vessel"] += 1
        elif review_id("mmsi", f"{vessel.id}|{mmsi}") in decided:
            counts["skipped"]["decided-review"] += 1        # decided once; a decision is never reopened
        else:
            a, b = entry["matched_days"], entry["unmatched_days"]
            ops.append({
                "op": "review.open", "kind": "mmsi", "fingerprint": f"{vessel.id}|{mmsi}", "subject_id": vessel.id,
                "candidate_json": {
                    "mmsi": mmsi, "ais_name": entry["ais_name"], "ship_type": None, "length_ft": None,
                    "home_port": vessel.port_id, "home_port_days": None, "schedule_days": a,
                    "history": {"source": doc["source"], "source_url": source_url, "from": doc["from"], "to": doc["to"],
                                "sampled_days": doc["sampled_days"], "matched_days": a, "unmatched_days": b,
                                "unreported_trip_days": entry["unreported_trip_days"], "median_trip_hours": round(float(entry["median_trip_hours"]), 1),
                                "name_agrees": bool(entry["ais_name"]) and name_norm(entry["ais_name"]) in vessel.names}},
                "proposal_json": {"vessel_id": vessel.id, "mmsi": mmsi, "match_method": doc["method"], "reason": REASON},
                "score": round(a / (a + b), 3), "opened_at": now})
            counts["proposed"] += 1
    return ops, counts, errors


def import_identity(path: Path, region_id: str, worker=None, now_ms: int | None = None) -> dict:
    """Check the file; with ``worker`` (None = a dry run: the file only) check it against the snapshot and post the
    reviews. Any error posts nothing; a file that cannot be read or parsed is refused without its path (it may name a boat)."""
    try:
        data = Path(path).read_bytes()
    except OSError:
        raise ValueError(READ_ERROR) from None
    try:
        parsed = json.loads(data.decode("utf-8"))
    except ValueError:
        raise ValueError("the evidence file is not UTF-8 JSON") from None
    doc, errors = check_file(parsed, region_id)
    if errors:
        raise ValueError("; ".join(errors))
    if worker is None:
        return {"entries": len(doc["entries"]), "proposed": 0, "posted": 0, "dry_run": True}
    now = iso_utc(round(time.time() * 1000) if now_ms is None else now_ms)
    vessels, reviews = read_snapshot(worker, region_id)
    ops, counts, errors = plan(doc, vessels, reviews, hashlib.sha256(data).hexdigest(), now)
    if not errors:
        errors = [f"operation {e['index'] + 1}: {e['error']}" for e in validate_ops(ops, region_id)[1]]
    if errors:
        raise ValueError("; ".join(errors))
    run_id = "identity-" + now.replace("-", "").replace(":", "").split(".")[0]
    for k in range(0, len(ops), OPS_PER_POST):
        worker.post("watch", {"region": region_id, "run_id": run_id, "ops": ops[k:k + OPS_PER_POST]})
    return {**counts, "posted": len(ops)}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="python -m skippercast.fleet.ais identity",
                                     description="Open mmsi reviews from an agent's public AIS history evidence.")
    sub = parser.add_subparsers(dest="command", required=True)
    im = sub.add_parser("import", help="check an MMSI evidence file and open its mmsi reviews")
    im.add_argument("file")
    im.add_argument("--region", required=True)
    im.add_argument("--dry-run", action="store_true", help="check the file only; no Worker call")
    args = parser.parse_args(argv)
    try:
        region = load_region(args.region)
        counts = import_identity(Path(args.file), region.id,
                                 None if args.dry_run else job_worker("use --dry-run to check only"))
    except (FleetConfigError, WorkerError, ValueError) as error:
        print(f"fleet ais identity: {error}", file=sys.stderr)
        return 2
    except OSError:                                     # never the raw message: it can carry the file's path
        print("fleet ais identity: an input/output error (details withheld: they can carry a path)", file=sys.stderr)
        return 2
    print(json.dumps(counts, sort_keys=True))
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
