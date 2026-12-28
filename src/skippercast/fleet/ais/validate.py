"""Validation of the AIS classifier against hand labels (design.md section 11 Validation, D10; CF-48).

``python -m skippercast.fleet.ais validate --region CA`` on the runner that holds the raw store:

1. **sync**: ``GET /api/fleet/jobs/labels`` lists the region's labelled trips with
   their labels (made in the admin's labelling view, ``#fleet-trip/<id>``,
   ``server/fleet/admin/labels.ts``). They are written to
   ``<FLEET_VAR>/<region>/ais/validation/labels.json``, and each labelled trip's
   raw positions (its departure minus an hour to its return plus an hour, from
   the store of its source: the listener's, or the MarineCadastre backfill's)
   are copied to ``validation/<trip id>.sqlite``. Retention never reads,
   moves or deletes anything in ``validation/`` (``store.py``), so a labelled
   trip's positions outlive the raw store's ``raw_days``; a copy whose trip has
   no label left is deleted here ("while the label exists", design.md section 5).
   A label whose trip a re-run replaced under another id comes as an orphan: its
   copy is kept and still scored.
   A sync adds whatever the raw store still holds to an existing copy, so a trip
   labelled while it was open is completed on later runs. ``fleet-ais.yml`` runs
   ``--sync-only`` after every scheduled processor run.
2. **score**: each copy is run through the processor's own steps (one fix a
   minute, ``segment.split_trips``, ``classify.classify_trip``) with the region's
   current thresholds, or ``--thresholds`` to re-test others, and compared with
   the labels minute by minute. Every whole minute that starts inside a label is
   one labelled minute; its prediction is the segment covering it, or ``none``
   when no derived trip covers it. Minutes the classifier marks ``gap`` (no
   positions) are reported but not scored.
3. **report**: precision and recall for fishing (the three fishing modes together:
   a drift minute predicted troll still counts as fishing; a prediction of
   ``uncertain`` is not fishing, but an ``uncertain`` hand label is unscored)
   and per scored label, a
   confusion table in minutes, trips scored and missing, labels by labeller kind
   (a person's ``users.id`` or ``agent:<name>``), and the target before any public
   use: at least 30 trips, fishing precision >= 0.8 and recall >= 0.7, and the same
   precision and recall for each fishing mode (``target.per_mode``; N7). A mode
   needs at least five trips with scored labels and 300 scored label minutes.
   Both trip-bootstrap intervals must clear their targets to report ``met``;
   an interval entirely below target is ``not met``, and unclear evidence is
   ``insufficient``.
   ``transit_lost`` counts the labelled fishing minutes the classifier called
   ``transit``, which discarding transit would have lost, in all and per mode;
   ``coverage`` counts scored trips by dominant labelled mode (the fishing label
   with the most minutes, else ``none``), by departure port and by local month
   of departure. ``validation/report.json`` and ``report.md`` hold it; both
   carry aggregates only, no MMSI, trip id or labeller id.

``--offline`` skips the sync and scores the copies and ``labels.json`` already
on disk; ``--labeller admin|agent|agent-approved`` scores one kind of labeller's labels
(``agent-approved``: an agent's labels approved by a second, different agent), so the
owner can review an agent-labelled set before approving it.

``--split holdout|tune|all`` (default ``all``) keeps a FIXED share of labelled trips out of tuning: a
trip is held out when ``sha256("skippercast-fleet-holdout-v1:" + trip id)``, read as an integer, mod
100 is below ``HOLDOUT_PERCENT`` (30). The assignment of an existing trip id is fixed. Threshold work uses
``tune`` and the score that is reported is the ``holdout`` one. The report records the split and the
segmentation version: changed trip cuts can change trip ids and therefore held-out membership.

Everything the classifier outputs is inferred from movement, never confirmed
fishing (D10); the report says so. Standard library only.
"""
from __future__ import annotations

import argparse
from bisect import bisect_right
from collections import Counter
from contextlib import closing
from dataclasses import astuple, dataclass, fields
from datetime import datetime
from fractions import Fraction
import hashlib
import json
import logging
import os
from pathlib import Path
import random
import re
import sqlite3
import sys
import tempfile
import time
from typing import Any, Iterable, Mapping, Sequence
from zoneinfo import ZoneInfo

from ..config import FleetConfigError, load_region
from ..do_not_collect import screen
from ..sinks import worker_base
from .classify import FISHING_KINDS, classifier_version, classify_trip
from .events import iso_utc
from .process import HOUR, MINUTE, STORES, Worker, WorkerError, downsample
from .segment import BASIS, ActivityThresholds, prepare, segmentation_version, split_trips
from .sources.base import AisPosition
from .store import ais_root

__all__ = ["HOLDOUT_PERCENT", "LABELS", "PREDICTIONS", "SPLITS", "TARGET", "Interval", "LabelledTrip", "confusion",
           "dominant_mode", "fetch_labels", "held_out", "job_worker", "main", "markdown", "metrics", "predict", "report",
           "score", "sync", "target", "transit_lost", "validation_dir"]

LABELS = ("in-port", "transit", "drift-anchor", "troll-slow", "troll-pelagic")
UNSCORED_LABELS = ("uncertain",)
PREDICTIONS = LABELS + UNSCORED_LABELS + ("gap", "none")
UNSCORED = ("gap",)
TARGET = {"trips": 30, "fishing_precision": 0.8, "fishing_recall": 0.7}   # also each mode's precision and recall
LEAD_MS = TAIL_MS = HOUR          # positions copied around a trip, so its departure and return are seen in port
LABELS_FILE, REPORT_JSON, REPORT_MD = "labels.json", "report.json", "report.md"
TRIP_ID = re.compile(r"^[0-9a-f]{32}$")
HOLDOUT_SALT, HOLDOUT_PERCENT = "skippercast-fleet-holdout-v1:", 30
SPLITS = ("all", "holdout", "tune")
_COLUMNS = tuple(f.name for f in fields(AisPosition))
_COPY_DDL = """CREATE TABLE IF NOT EXISTS positions (
  mmsi INTEGER NOT NULL, ts INTEGER NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL,
  sog REAL, cog REAL, heading INTEGER, nav_status INTEGER, msg_type TEXT NOT NULL, source TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (mmsi, ts, source)) WITHOUT ROWID"""

log = logging.getLogger("skippercast.fleet.ais.validate")


# ---------------------------------------------------------------- scoring (pure)

@dataclass(frozen=True)
class Interval:
    """``[start, end)`` in epoch milliseconds with a label or a predicted kind."""
    start: int
    end: int
    kind: str


def _minutes(interval: Interval) -> range:
    """The whole minutes that start inside the interval."""
    first = -(-interval.start // MINUTE) * MINUTE
    return range(first, interval.end, MINUTE)


def _empty_table() -> dict[str, dict[str, int]]:
    return {label: dict.fromkeys(PREDICTIONS, 0) for label in LABELS + UNSCORED_LABELS}


def confusion(labels: Iterable[Interval], predictions: Iterable[Interval]) -> dict[str, dict[str, int]]:
    """Minutes by label (rows) and prediction (columns). A minute two labels share counts once, for the earlier one."""
    table = _empty_table()
    preds = sorted(predictions, key=lambda p: (p.start, p.end))
    starts = [p.start for p in preds]
    seen: set[int] = set()
    for label in sorted(labels, key=lambda x: (x.start, x.end)):
        if label.kind not in table:
            raise ValueError(f"unknown label {label.kind!r}")
        for minute in _minutes(label):
            if minute in seen:
                continue
            seen.add(minute)
            i = bisect_right(starts, minute) - 1   # segments tile their trips, so only the latest start can cover it
            kind = preds[i].kind if i >= 0 and minute < preds[i].end and preds[i].kind in PREDICTIONS else "none"
            table[label.kind][kind] += 1
    return table


def add(total: dict[str, dict[str, int]], part: Mapping[str, Mapping[str, int]]) -> dict[str, dict[str, int]]:
    for label, row in part.items():
        for kind, n in row.items():
            total[label][kind] += n
    return total


def _ratio(a: int, b: int) -> float | None:
    return round(a / b, 3) if b else None


def _trip_bounds(counts: list[tuple[int, int, int]]) -> tuple[float, float, float, float]:
    """95% percentile bounds for precision and recall, resampling whole trips with replacement."""
    rng = random.Random(0)
    population = sorted(counts)
    precision, recall = [], []
    for _ in range(2000):
        agree, predicted, labelled = map(sum, zip(*rng.choices(population, k=len(population))))
        # A draw without a denominator provides no positive evidence for passing.
        precision.append(agree / predicted if predicted else 0.0)
        recall.append(agree / labelled if labelled else 0.0)
    precision.sort()
    recall.sort()
    return precision[50], precision[1949], recall[50], recall[1949]


def metrics(table: Mapping[str, Mapping[str, int]], *,
            trip_tables: Iterable[Mapping[str, Mapping[str, int]]] = ()) -> dict[str, Any]:
    """Minute scores and, given trip tables, trip-clustered per-mode evidence. Gaps are not scored."""
    scored = [k for k in PREDICTIONS if k not in UNSCORED]
    kinds = {}
    for k in LABELS:
        tp = table[k][k]
        labelled = sum(table[k][p] for p in scored)
        predicted = sum(table[t][k] for t in LABELS)
        kinds[k] = {"labelled_min": labelled, "predicted_min": predicted, "agree_min": tp,
                    "precision": _ratio(tp, predicted), "recall": _ratio(tp, labelled)}
    by_mode: dict[str, list[tuple[int, int, int]]] = {k: [] for k in FISHING_KINDS}
    for part in trip_tables:
        for mode, counts in by_mode.items():
            labelled = sum(part[mode][k] for k in scored)
            predicted = sum(part[k][mode] for k in LABELS)
            if labelled or predicted:
                counts.append((part[mode][mode], predicted, labelled))
    for mode, counts in by_mode.items():
        evidence = kinds[mode]
        trips = sum(labelled > 0 for _, _, labelled in counts)
        lo = hi = recall_lo = recall_hi = None
        if trips >= 5 and evidence['labelled_min'] >= 300:
            lo, hi, recall_lo, recall_hi = _trip_bounds(counts)
        evidence.update(trips=trips, ci_low=lo, ci_high=hi, recall_ci_low=recall_lo, recall_ci_high=recall_hi)
    tp = sum(table[t][p] for t in FISHING_KINDS for p in FISHING_KINDS)
    labelled = sum(table[t][p] for t in FISHING_KINDS for p in scored)
    predicted = sum(table[t][p] for t in LABELS for p in FISHING_KINDS)
    total = sum(sum(row.values()) for row in table.values())
    gap = sum(table[t][p] for t in LABELS for p in UNSCORED)
    uncertain = sum(n for t in UNSCORED_LABELS for n in table.get(t, {}).values())
    return {"minutes": {"labelled": total, "scored": total - gap - uncertain,
                        "gap_unscored": gap, "uncertain_unscored": uncertain},
            "fishing": {"labelled_min": labelled, "predicted_min": predicted, "agree_min": tp,
                        "precision": _ratio(tp, predicted), "recall": _ratio(tp, labelled)},
            "kinds": kinds, "confusion": {k: dict(v) for k, v in table.items()}}


def score(labels: Iterable[Interval], predictions: Iterable[Interval]) -> dict[str, Any]:
    return metrics(confusion(labels, predictions))


def _passes(v: Mapping) -> bool:
    """Both targets met, judged from the exact minute counts: the rounded ratios are for display only."""
    predicted, labelled = v["predicted_min"], v["labelled_min"]
    return bool(predicted and labelled
                and Fraction(v["agree_min"], predicted) >= Fraction(str(TARGET["fishing_precision"]))
                and Fraction(v["agree_min"], labelled) >= Fraction(str(TARGET["fishing_recall"])))


def _mode_target(v: Mapping) -> dict:
    status = 'insufficient'
    if v['ci_low'] is not None:
        limits = ((v['ci_low'], v['ci_high'], TARGET['fishing_precision']),
                  (v['recall_ci_low'], v['recall_ci_high'], TARGET['fishing_recall']))
        if all(lo >= goal for lo, _, goal in limits):
            status = 'met'
        elif any(hi < goal for _, hi, goal in limits):
            status = 'not met'
    keys = ('precision', 'recall', 'trips', 'labelled_min', 'ci_low', 'ci_high', 'recall_ci_low', 'recall_ci_high')
    return {**{k: v[k] for k in keys}, 'status': status, 'met': status == 'met'}


def target(result: Mapping, trips: int) -> dict[str, Any]:
    """The overall point targets plus the independent sample and interval gate for every mode."""
    overall = trips >= TARGET["trips"] and _passes(result["fishing"])
    modes = {m: _mode_target(result["kinds"][m]) for m in FISHING_KINDS}
    return {**TARGET, "overall_met": overall, "per_mode": modes, "met": overall and all(v["met"] for v in modes.values())}


def transit_lost(table: Mapping[str, Mapping[str, int]]) -> dict[str, Any]:
    """Labelled fishing minutes predicted ``transit``: what discarding transit would have lost."""
    modes = {m: table[m]["transit"] for m in FISHING_KINDS}
    labelled = sum(table[m][p] for m in FISHING_KINDS for p in PREDICTIONS if p not in UNSCORED)
    return {"minutes": sum(modes.values()), "share": _ratio(sum(modes.values()), labelled), "modes": modes}


def dominant_mode(labels: Iterable[Interval]) -> str:
    """The fishing label with the most labelled minutes (earlier mode on a tie), else ``none``."""
    minutes = Counter()
    for x in labels:
        if x.kind in FISHING_KINDS:
            minutes[x.kind] += len(_minutes(x))
    return max(FISHING_KINDS, key=lambda m: (minutes[m], -FISHING_KINDS.index(m))) if minutes else "none"


def predict(positions: Iterable[AisPosition], ports: Sequence, thresholds: ActivityThresholds) -> list[Interval]:
    """The processor's segments for one MMSI's positions (one fix a minute, trips, classification)."""
    rows = downsample(prepare(positions))
    out: list[Interval] = []
    for trip in split_trips(rows, ports, thresholds):
        out.extend(Interval(s.started_at, s.ended_at, s.kind) for s in classify_trip(trip, ports, thresholds).segments)
    return out


# ---------------------------------------------------------------- labelled trips and their copies

@dataclass(frozen=True)
class LabelledTrip:
    """A labelled trip from the job route. An orphan's trip row is gone (a re-run replaced it under another id):
    its trip fields are null, and only the copy already on disk, which holds that trip's MMSI and source, is left."""
    id: str
    mmsi: int | None
    source: str | None
    departed_ms: int | None
    returned_ms: int | None
    status: str
    depart_port_id: str | None
    labels: tuple[dict, ...]

    @property
    def orphan(self) -> bool:
        return self.mmsi is None or self.source is None or self.departed_ms is None

    @classmethod
    def from_row(cls, row: Mapping) -> "LabelledTrip":
        if not TRIP_ID.match(str(row.get("id", ""))):
            raise ValueError("a labelled trip needs a 32-hex id")
        orphan = bool(row.get("orphan")) or row.get("mmsi") is None
        return cls(row["id"], None if orphan else int(row["mmsi"]), None if orphan else str(row["source"]),
                   None if orphan else _ms(row["departed_at"]),
                   None if orphan or row.get("returned_at") is None else _ms(row["returned_at"]),
                   str(row.get("status") or ""), row.get("depart_port_id"), tuple(dict(x) for x in row.get("labels") or ()))

    def intervals(self, labeller: str = "all") -> list[Interval]:
        return [Interval(_ms(x["started_at"]), _ms(x["ended_at"]), x["label"]) for x in self.labels
                if labeller == "all" or _labeller_kind(x.get("labeller")) == labeller]


def _ms(iso: str) -> int:
    return round(datetime.fromisoformat(str(iso).replace("Z", "+00:00")).timestamp() * 1000)


def held_out(trip_id: str) -> bool:
    """Whether a labelled trip is in the fixed held-out set (module docstring): depends on its id only."""
    digest = hashlib.sha256((HOLDOUT_SALT + str(trip_id)).encode("utf-8")).digest()
    return int.from_bytes(digest, "big") % 100 < HOLDOUT_PERCENT


def _labeller_kind(labeller) -> str:
    """``agent`` (proposed), ``agent-approved`` (approved by a second agent) or ``admin`` (a person)."""
    text = str(labeller or "")
    return "agent" if text.startswith("agent:") else "agent-approved" if text.startswith("agent-approved:") else "admin"


def job_worker(instead: str) -> Worker:
    """The Worker client; a one-line error outside a ``fleet-ais.yml`` job, which alone has the GitHub OIDC token."""
    if not all(os.environ.get(k) for k in ("ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN")):
        raise WorkerError(f"no job token here: run it through fleet-ais.yml, or {instead}")
    return Worker(worker_base())


def validation_dir(root: Path) -> Path:
    """``<FLEET_VAR>/<region>/ais/validation``."""
    return Path(root) / "validation"


def _trip_id(value) -> bool:
    return isinstance(value, str) and TRIP_ID.fullmatch(value) is not None


def fetch_labels(worker, region_id: str) -> list[dict]:
    """Every labelled trip of the region from ``GET /api/fleet/jobs/labels`` (pages by trip id).

    The inventory is admitted whole or not at all: ``sync`` prunes whatever it omits, so a page that breaks
    the producer's contract (``{region, trips, next}``, rows by strictly increasing id, ``next`` null on the last
    page and otherwise the page's last id) raises ``WorkerError`` naming only the page number.
    """
    trips, cursor, ordinal = [], "", 0
    while True:
        ordinal += 1
        page = worker.get("labels", region=region_id, **({"cursor": cursor} if cursor else {}))

        def refuse(reason: str):
            return WorkerError(f"labels page {ordinal}: {reason}")

        if not isinstance(page, dict) or page.get("region") != region_id:
            raise refuse("not a page of this region's labels")
        rows = page.get("trips")
        if not isinstance(rows, list) or "next" not in page:
            raise refuse("trips or next is missing")
        last = cursor
        for row in rows:
            if not isinstance(row, dict) or not _trip_id(row.get("id")):
                raise refuse("a trip has no valid id")
            if row["id"] <= last:
                raise refuse("trip ids are not in increasing order")
            last = row["id"]
        trips.extend(rows)
        following = page["next"]
        if following is None:
            return trips
        if not _trip_id(following) or not rows or following != last:
            raise refuse("next is not the last trip id of the page")
        cursor = following


def _write_json(path: Path, document) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as out:
            json.dump(document, out, sort_keys=True, indent=1)
        os.replace(temporary, path)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise


def _copy(path: Path, rows: Iterable[AisPosition]) -> int:
    """Add positions to a trip's copy (a repeated key is ignored); the rows it now holds."""
    with closing(sqlite3.connect(path)) as conn:
        with conn:
            conn.execute(_COPY_DDL)
            conn.executemany(f"INSERT OR IGNORE INTO positions ({', '.join(_COLUMNS)}) "
                             f"VALUES ({', '.join('?' * len(_COLUMNS))})", (astuple(r) for r in rows))
        return conn.execute("SELECT count(*) FROM positions").fetchone()[0]


def read_copy(path: Path) -> list[AisPosition]:
    """A trip copy's positions by time."""
    with closing(sqlite3.connect(f"file:{path}?mode=ro", uri=True)) as conn:
        return [AisPosition(*r) for r in conn.execute(f"SELECT {', '.join(_COLUMNS)} FROM positions ORDER BY ts, source")]


def sync(region, worker, root: Path | None = None, now_ms: int | None = None) -> dict:
    """Fetch the labels, copy labelled trips' raw positions to ``validation/`` and drop copies without a label."""
    root = Path(root) if root is not None else ais_root(region.id)
    now = round(time.time() * 1000) if now_ms is None else now_ms
    rows = screen(region.id, fetch_labels(worker, region.id))
    trips = [LabelledTrip.from_row(r) for r in rows]
    directory = validation_dir(root)
    directory.mkdir(parents=True, exist_ok=True)
    _write_json(directory / LABELS_FILE, {"region": region.id, "fetched_at": iso_utc(now), "trips": rows})
    longest = int(max(region.thresholds["activity"]["max_open_trip_hours"].values()) * HOUR)
    counts = {"trips": len(trips), "copied": 0, "positions": 0, "empty": 0, "unsupported": 0, "orphaned": 0, "removed": 0}
    for trip in trips:
        if trip.orphan:   # its labels remain: keep the copy as it is
            counts["orphaned"] += 1
            continue
        if trip.source not in STORES:   # no raw store on this runner for that source
            counts["unsupported"] += 1
            continue
        end = trip.returned_ms if trip.returned_ms is not None else min(now, trip.departed_ms + longest)
        found = list(STORES[trip.source](root).read_positions(trip.departed_ms - LEAD_MS, end + TAIL_MS, [trip.mmsi]))
        held = _copy(directory / f"{trip.id}.sqlite", found)
        counts["copied"] += 1
        counts["positions"] += held
        counts["empty"] += held == 0
    keep = {t.id for t in trips}
    for entry in sorted(directory.iterdir()):
        stem = entry.name.split(".", 1)[0]
        if TRIP_ID.match(stem) and entry.name.startswith(stem + ".sqlite") and stem not in keep \
                and entry.is_file() and not entry.is_symlink():
            entry.unlink()
            counts["removed"] += entry.name == stem + ".sqlite"
    return counts


# ---------------------------------------------------------------- the report

def _trip_coverage(trip: LabelledTrip, labels: list[Interval]) -> tuple[float | None, list[Interval] | None]:
    """Return the labelled share and, for complete trips, labels clipped to the trip window."""
    start, end = trip.departed_ms, trip.returned_ms
    if start is None or end is None or end <= start:
        return None, None  # no trustworthy full window for a still-open or orphaned trip
    window = _minutes(Interval(start, end, ""))
    if not window:
        return None, None
    clipped = [Interval(max(start, x.start), min(end, x.end), x.kind) for x in labels
               if x.end > start and x.start < end]
    # Merge labelled minute runs, including overlaps, and measure the longest uncovered run.
    cursor, labelled, gap = window.start, 0, 0
    for run in sorted(filter(bool, map(_minutes, clipped)), key=lambda r: r.start):
        stop = run[-1] + MINUTE
        gap = max(gap, run.start - cursor)
        labelled += max(0, stop - max(cursor, run.start)) // MINUTE
        cursor = max(cursor, stop)
    gap = max(gap, window[-1] + MINUTE - cursor)
    return _ratio(labelled, len(window)), clipped if labelled and gap < 5 * MINUTE else None


def _has_scored_minutes(table: Mapping[str, Mapping[str, int]]) -> bool:
    return any(n for label in LABELS for kind, n in table[label].items() if kind not in UNSCORED)


def report(region, root: Path | None = None, *, thresholds: ActivityThresholds | None = None, labeller: str = "all",
           split: str = "all", now_ms: int | None = None) -> dict:
    """Score every labelled trip that has a copy and is on ``split``'s side (module docstring)."""
    if split not in SPLITS:
        raise ValueError(f"split must be one of {', '.join(SPLITS)}")
    root = Path(root) if root is not None else ais_root(region.id)
    th = thresholds or ActivityThresholds.from_region(region)
    directory = validation_dir(root)
    try:
        document = json.loads((directory / LABELS_FILE).read_text(encoding="utf-8"))
    except FileNotFoundError:
        document = {"trips": []}
    table, whole_table = _empty_table(), _empty_table()
    scored, missing, by_labeller, ports = 0, 0, Counter(), set()
    coverage = {"modes": Counter(), "ports": Counter(), "months": Counter()}
    shares: list[float] = []
    unknown = 0
    zone = ZoneInfo(region.timezone)
    parts, whole_parts = [], []
    for row in document.get("trips") or []:
        trip = LabelledTrip.from_row(row)
        if split != "all" and held_out(trip.id) != (split == "holdout"):
            continue
        labels = trip.intervals(labeller)
        path = directory / f"{trip.id}.sqlite"
        if not labels or (trip.orphan and not path.is_file()):   # an orphan without a copy here is another region's
            continue
        by_labeller.update(_labeller_kind(x.get("labeller")) for x in trip.labels
                           if labeller == "all" or _labeller_kind(x.get("labeller")) == labeller)
        positions = read_copy(path) if path.is_file() else []
        if not trip.orphan:   # a copy holds one trip's MMSI and source; an orphan's are no longer listed
            positions = [p for p in positions if p.mmsi == trip.mmsi and p.source == trip.source]
        if not positions:
            missing += 1
            continue
        predictions = predict(positions, region.ports, th)
        part = confusion(labels, predictions)
        add(table, part)  # Keep unscored minutes even for trips that don't count.
        if not _has_scored_minutes(part):
            continue
        share, complete = _trip_coverage(trip, labels)
        if share is None:
            unknown += 1
        else:
            shares.append(share)
        if complete is not None:
            whole = confusion(complete, predictions)
            if _has_scored_minutes(whole):
                add(whole_table, whole)
                whole_parts.append(whole)
        scored += 1
        parts.append(part)
        ports.add(trip.depart_port_id)
        coverage["modes"][dominant_mode(labels)] += 1
        coverage["ports"][trip.depart_port_id or "unknown"] += 1
        coverage["months"]["unknown" if trip.departed_ms is None
                           else datetime.fromtimestamp(trip.departed_ms / 1000, zone).strftime("%Y-%m")] += 1
    result = metrics(table, trip_tables=parts)
    whole = metrics(whole_table, trip_tables=whole_parts)
    return {"region": region.id, "computed_at": iso_utc(round(time.time() * 1000) if now_ms is None else now_ms),
            "classifier_version": classifier_version(th), "segmentation_version": segmentation_version(th, region.ports),
            "basis": BASIS, "labeller": labeller, "split": split,
            "trips": {"scored": scored, "missing": missing, "ports": len(ports - {None})},
            "labels": dict(sorted(by_labeller.items())), **result, "transit_lost": transit_lost(table),
            "coverage": {**{k: dict(sorted(v.items())) for k, v in coverage.items()},
                         "labelled_share": sorted(shares), "unknown_window_trips": unknown},
            "target": target(result, scored),
            "whole_trip": {"trips": len(whole_parts), "fishing": whole["fishing"],
                           "per_mode": {m: _mode_target(whole["kinds"][m]) for m in FISHING_KINDS}}}


def _pct(value) -> str:
    return "—" if value is None else f"{value:.3f}"


def _counts(counts: Mapping[str, int]) -> str:
    return ", ".join(f"{k} {n}" for k, n in counts.items()) or "none"


def _split_text(split: str) -> str:
    return {"all": "all labelled trips (not a held-out score)",
            "holdout": f"held-out trips only (fixed {HOLDOUT_PERCENT}%, never used for tuning)",
            "tune": f"tuning trips only (the {100 - HOLDOUT_PERCENT}% outside the held-out set)"}[split]


def markdown(r: Mapping) -> str:
    """The report as Markdown: aggregates only (no MMSI, trip id or labeller id)."""
    f, t, lost, cov = r["fishing"], r["target"], r["transit_lost"], r["coverage"]
    version = r.get("segmentation_version")
    segmentation = f"Segmentation `{version}`; trip ID basis: (mmsi, departed_at, source)." if version else ""
    lines = [f"## AIS classification validation, {r['region']}", "",
             f"Classifier `{r['classifier_version']}`, scored {r['computed_at']}. Segment kinds are inferred from "
             "movement (speed and track shape), never confirmed fishing; hand labels are the reference.",
             *([segmentation] if segmentation else []), "",
             f"- Trips scored: {r['trips']['scored']} (target {t['trips']}); without positions: {r['trips']['missing']}; "
             f"departure ports: {r['trips']['ports']}",
             f"- Labels: {', '.join(f'{k} {n}' for k, n in r['labels'].items()) or 'none'}"
             + (f" (only {r['labeller']} labels scored)" if r["labeller"] != "all" else ""),
             f"- Split: {_split_text(r.get('split', 'all'))}",
             f"- Minutes: {r['minutes']['labelled']} labelled, {r['minutes']['scored']} scored, "
             f"{r['minutes']['gap_unscored']} in gaps, {r['minutes']['uncertain_unscored']} labelled uncertain (not scored)",
             f"- **Fishing precision {_pct(f['precision'])}, recall {_pct(f['recall'])}** "
             f"(target {t['fishing_precision']} and {t['fishing_recall']}, overall and per mode): "
             f"{'met' if t['met'] else 'not met'}",
             "- Per mode (precision / recall; 95% trip bootstrap): " + "; ".join(
                f"{m} {_pct(v['precision'])} / {_pct(v['recall'])} {v['status']} "
                f"({v['trips']} labelled trips, {v['labelled_min']} scored label min; "
                f"CI {_pct(v['ci_low'])}–{_pct(v['ci_high'])} / {_pct(v['recall_ci_low'])}–{_pct(v['recall_ci_high'])})"
                for m, v in t["per_mode"].items()),
             f"- Transit lost: {lost['minutes']} labelled fishing minutes called transit (share {_pct(lost['share'])}; "
             f"{_counts(lost['modes'])})",
             f"- Trips by dominant labelled mode: {_counts(cov['modes'])}; by port: {_counts(cov['ports'])}; "
             f"by month: {_counts(cov['months'])}"]
    if "whole_trip" in r:
        whole = r["whole_trip"]
        w = whole["fishing"]
        shares = cov["labelled_share"]
        share_range = f"{shares[0]:.1%}–{shares[-1]:.1%}" if shares else "unavailable"
        lines.extend([
            f"- Labelled share per scored trip with a known window: {share_range}; "
            f"unknown windows: {cov['unknown_window_trips']}",
            f"- Whole-trip fishing precision {_pct(w['precision'])}, recall {_pct(w['recall'])} "
            f"(trips: {whole['trips']}; no unlabelled run of 5 minutes or longer)",
            "- Whole-trip per mode: " + "; ".join(
                f"{m} {_pct(v['precision'])} / {_pct(v['recall'])} {v['status']}"
                for m, v in whole["per_mode"].items()),
        ])
    lines += ["", "| Label | Precision | Recall | Labelled min | Predicted min |", "| --- | --- | --- | --- | --- |"]
    lines += [f"| {k} | {_pct(v['precision'])} | {_pct(v['recall'])} | {v['labelled_min']} | {v['predicted_min']} |"
              for k, v in r["kinds"].items()]
    lines += ["", "Confusion (minutes; rows are labels, columns the classifier's output):", "",
              "| Label | " + " | ".join(PREDICTIONS) + " |", "| --- |" + " --- |" * len(PREDICTIONS)]
    lines += [f"| {k} | " + " | ".join(str(row[p]) for p in PREDICTIONS) + " |" for k, row in r["confusion"].items()]
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------- command line

def _check_override(base: dict, override: dict, where: str = "") -> None:
    """Every key path of ``override`` exists in ``base``, sections stay sections and numbers are finite."""
    for key, value in override.items():
        if key not in base and where != "max_open_trip_hours.":   # new vessel classes are allowed there
            raise ValueError(f"--thresholds: unknown key {where}{key}")
        if isinstance(base.get(key), dict):
            if not isinstance(value, dict):
                raise ValueError(f"--thresholds: {where}{key} must be an object of thresholds")
            _check_override(base[key], value, f"{where}{key}.")
        # abs() <= max float is math.isfinite without the OverflowError a huge JSON integer would raise.
        elif isinstance(value, bool) or not isinstance(value, (int, float)) or not abs(value) <= sys.float_info.max:
            raise ValueError(f"--thresholds: {where}{key} must be a finite number")


def _thresholds(region, path: str | None) -> ActivityThresholds | None:
    """The region's activity thresholds with ``path``'s JSON object merged over them (nested one level)."""
    if not path:
        return None
    try:
        override = json.loads(Path(path).read_text(encoding="utf-8"))
    except (ValueError, RecursionError) as error:   # UnicodeDecodeError and JSONDecodeError are ValueErrors
        raise ValueError("--thresholds: not readable JSON") from error
    if not isinstance(override, dict):
        raise ValueError("--thresholds takes a JSON object of activity thresholds")
    base = json.loads(json.dumps(ActivityThresholds.from_region(region).raw))
    _check_override(base, override)
    for key, value in override.items():
        base[key] = {**base[key], **value} if isinstance(value, dict) and isinstance(base.get(key), dict) else value
    return ActivityThresholds.from_mapping(base)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="python -m skippercast.fleet.ais validate", description=__doc__.splitlines()[0])
    parser.add_argument("--region", required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--sync-only", action="store_true", help="copy labelled trips' positions; no report")
    mode.add_argument("--offline", action="store_true", help="score the copies on disk; no Worker call")
    parser.add_argument("--labeller", choices=("all", "admin", "agent", "agent-approved"), default="all")
    parser.add_argument("--split", choices=SPLITS, default="all",
                        help="score only the fixed held-out trips, only the tuning trips, or all")
    parser.add_argument("--thresholds", help="a JSON file of activity thresholds to re-test instead of the region's")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    try:
        region = load_region(args.region)
        thresholds = None if args.sync_only else _thresholds(region, args.thresholds)   # checked before any sync
        root = ais_root(region.id)
        if not args.offline:
            counts = sync(region, job_worker("use --offline to score the last sync"), root)
            print(json.dumps({"sync": counts}, sort_keys=True))
            if args.sync_only:
                return 0
        result = report(region, root, thresholds=thresholds, labeller=args.labeller, split=args.split)
    except (FleetConfigError, WorkerError, ValueError, OSError) as error:
        print(f"fleet ais validate: {error}", file=sys.stderr)
        return 2
    directory = validation_dir(root)
    _write_json(directory / REPORT_JSON, result)
    text = markdown(result)
    (directory / REPORT_MD).write_text(text, encoding="utf-8")
    print(text)
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
