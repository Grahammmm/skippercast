"""Agent labelling for the classifier's validation (N7; design.md section 11 Validation).

``python -m skippercast.fleet.ais label export --region CA --out <dir>`` on the data runner
derives the source store's trips with the processor's own steps (one fix a minute,
``segment.split_trips``, ``classify.classify_trip``; trip ids as ``process.derive`` makes them)
and writes one JSON per trip that ``validation/labels.json`` (the last sync) does not list as
labelled. ``--from``/``--to`` (region-local days, inclusive) keep departures in that window.
Each file holds the trip's id, ports, times, the window labels must fall in, and a minute by
minute summary: reported SOG, course change since the previous fix, distance to the nearest
port geofence, local hour, and ``classifier_hint``, the classifier's current kind. The hint is
for orientation only: labels come from judging the track, never from copying it. ``--out``
resolves under ``<FLEET_VAR>/<region>/ais`` and must stay under FLEET_VAR and out of the
checkout's tracked files.

``label import <file.json>`` checks a proposed-labels file, a list of
``{trip_id, labeller: "agent:<name>", labels: [{started_at, ended_at, label, basis}]}`` (the
admin view's rules, ``server/fleet/admin/labels.ts``, plus each trip's export window; an empty
``labels`` list withdraws that agent's labels), then posts each trip to ``POST
/api/fleet/jobs/labels``, which replaces that agent's labels on the trip. A failed local check
posts nothing; a Worker refusal stops at that trip and leaves the earlier ones imported, and a
re-run is safe. Posting needs ``fleet-ais.yml``'s job token; ``--dry-run`` only checks. Errors
and output name entries and labels by position, never by trip id or time.
An ``uncertain`` hand label is for offline validation only; importing or approving it is not supported.

``label approve <file.json>`` posts a SECOND agent's approval: a list of ``{trip_id, labeller:
"agent:<proposer>", approver: "agent:<other>", labels: [{started_at, ended_at, label}]}``, the exact set
the approver reviewed, to ``POST /api/fleet/jobs/labels/approve``. The Worker approves a trip only when the
proposer's labels on it are exactly that set, and records them as ``agent-approved:<approver>``, apart from
admin labels. The approver must differ from the proposer. ``--dry-run`` as ``import``; posting needs the
label-approval job's token (``fleet-label-approve.yml`` in the private scheduler repository): the Worker
refuses an approval from any other job identity, ``fleet-ais.yml`` (the proposer's import) included.
Posting also needs ``--verdict <verdict.md>``, the independent reviewer's verdict: one ``<KEY> <commitment>
APPROVE`` or ``<KEY> <commitment> REJECT <reason>`` line per reviewed label (KEY like ``A1``; the commitment is
the one the blind packet shows next to that label) and one ``BATCH <n> approver=<name> approved=<k>
rejected=<m>`` line. With it every label in the file carries its ``review_key``; the file must hold exactly the
verdict's APPROVEd keys, once each (no REJECTed or unreviewed label, none left out), every entry's approver must
be the verdict's approver (``agent:`` + the name, characters outside ``[A-Za-z0-9._-]`` as ``-``), and each
label's ``review_commitment(batch, key, trip id, label)`` must equal the commitment the reviewer approved, so a
trip, span, label type, key or batch changed after the review is refused before anything is posted. The
``review_key`` is checked and dropped before posting. Limit: the reviewer sees the packet's relative minutes and
the commitment, not the trip id or times; the commitment fixes the payload at packet time, and the packet builder
(the proposer) computes it.
"""
from __future__ import annotations

import argparse
from bisect import bisect_right
from collections import defaultdict
from datetime import date, datetime, time as dtime, timedelta
import hashlib
import json
import re
import sys
import time
from pathlib import Path
from typing import NamedTuple
from zoneinfo import ZoneInfo

from ...paths import repo_root
from ..config import FleetConfigError, load_region
from .classify import classify_trip
from .events import iso_utc, trip_id
from .process import HOUR, STORES, WorkerError, downsample
from .segment import BASIS, ActivityThresholds, offshore_nm, prepare, split_trips
from .store import ais_root, fleet_var
from .validate import LABELS, LABELS_FILE, TRIP_ID, _ms, _write_json, job_worker, validation_dir

__all__ = ["COLUMNS", "Verdict", "approve_check", "approve_labels", "check", "export", "import_labels", "main",
           "read_verdict", "refusal", "review_commitment", "summary"]

COLUMNS = ("t", "sog_kn", "course_change_deg", "port_nm", "local_hour", "classifier_hint")
HINT = "classifier_hint is the classifier's current kind: a hint, do not copy it as a label"
LABELLER = re.compile(r"^agent:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
ISO = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$")
MAX_LABELS, MAX_BASIS, MIN_LABEL_MS = 200, 500, 60_000   # labels.ts
VERDICT_LINE = re.compile(r"(?P<key>[A-Z]{1,3}[0-9]{1,4}) (?P<commit>[0-9a-f]{32}) (?P<decision>APPROVE|REJECT)"
                          r"(?: (?P<reason>.+))?")
VERDICT_BATCH = re.compile(r"BATCH (?P<batch>[1-9][0-9]{0,5}) approver=(?P<approver>\S+) approved=(?P<approved>[0-9]+) "
                           r"rejected=(?P<rejected>[0-9]+)")
REVIEW_SALT = "skippercast-fleet-review-v1"


class Verdict(NamedTuple):
    """A reviewer's verdict: ``agent:<approver>``, the batch number and ``{key: (decision, commitment)}``."""
    approver: str
    batch: int
    decisions: dict[str, tuple[str, str]]


def review_commitment(batch: int, key: str, trip: str, label: dict) -> str:
    """The reviewed payload's commitment: 32 hex characters of SHA-256 over the batch, the review key, the
    trip id and the normalised span and label. The blind packet shows it next to each label and the reviewer
    copies it onto its decision line, so the reviewer attests to it without seeing the trip id or times;
    ``label approve`` recomputes it from the file, and a changed payload, key or batch no longer matches."""
    fields = (REVIEW_SALT, str(int(batch)), key, trip, iso_utc(_ms(label["started_at"])),
              iso_utc(_ms(label["ended_at"])), label["label"])
    return hashlib.sha256("\n".join(fields).encode("utf-8")).hexdigest()[:32]


def _turn(a: float | None, b: float | None) -> float | None:
    return None if a is None or b is None else round(abs((b - a + 180.0) % 360.0 - 180.0), 1)


def summary(trip, segments, ports, zone: ZoneInfo) -> list[list]:
    """One row per fix (one a minute) in ``COLUMNS`` order."""
    starts, rows, course = [s.started_at for s in segments], [], None
    for p in trip.positions:
        i = bisect_right(starts, p.ts) - 1
        hint = segments[i].kind if i >= 0 and p.ts < segments[i].ended_at else None
        rows.append([iso_utc(p.ts), None if p.sog is None else round(p.sog, 1), _turn(course, p.cog),
                     round(offshore_nm(ports, p.lat, p.lon), 2), datetime.fromtimestamp(p.ts / 1000, zone).hour, hint])
        course = p.cog if p.cog is not None else course
    return rows


def _out_dir(root: Path, out: str) -> Path:
    path = (root / out).resolve()
    checkout = repo_root().resolve()
    if not path.is_relative_to(fleet_var().resolve()) or (
            path.is_relative_to(checkout) and not path.is_relative_to(checkout / "var")):
        raise ValueError("--out must be under FLEET_VAR and outside the checkout's tracked files")
    return path


def export(region, out: str, *, source: str | None = None, window: tuple[int, int] | None = None,
           root: Path | None = None, now_ms: int | None = None) -> dict:
    """Write one summary file per unlabelled trip (module docstring); returns counts.

    ``source`` is the region's ``ais.source`` when not given, as in ``process.run``."""
    if source is None:
        source = region.ais.source if region.ais.source in STORES else "aisstream"
    if source not in STORES:
        raise ValueError(f"no raw store for source {source!r}")
    root = Path(root) if root is not None else ais_root(region.id)
    directory = _out_dir(root, out)
    now = round(time.time() * 1000) if now_ms is None else now_ms
    th, zone = ActivityThresholds.from_region(region), ZoneInfo(region.timezone)
    try:
        synced = json.loads((validation_dir(root) / LABELS_FILE).read_text(encoding="utf-8"))
    except FileNotFoundError:
        synced = {}
    labelled = {str(t.get("id")) for t in synced.get("trips") or [] if isinstance(t, dict)}
    start, end = window or (0, now)
    longest = int(max(region.thresholds["activity"]["max_open_trip_hours"].values()) * HOUR)
    by_mmsi = defaultdict(list)
    for p in STORES[source](root).read_positions(start - HOUR, min(end + longest, now)):
        if p.source == source:
            by_mmsi[p.mmsi].append(p)
    counts = {"vessels": len(by_mmsi), "trips": 0, "labelled": 0, "written": 0}
    for mmsi in sorted(by_mmsi):
        for trip in split_trips(downsample(prepare(by_mmsi[mmsi])), region.ports, th, now_ms=now):
            if not start <= trip.departed_at < end:
                continue
            counts["trips"] += 1
            tid = trip_id(mmsi, trip.departed_at, source)
            if tid in labelled:
                counts["labelled"] += 1
                continue
            result = classify_trip(trip, region.ports, th)
            to = trip.returned_at if trip.status != "open" else max((x.ended_at for x in result.segments), default=now)
            _write_json(directory / f"{tid}.json", {
                "trip_id": tid, "region": region.id, "source": source, "status": trip.status,
                "depart_port_id": trip.depart_port_id, "return_port_id": trip.return_port_id,
                "departed_at": iso_utc(trip.departed_at),
                "returned_at": None if trip.status == "open" else iso_utc(trip.returned_at),
                "window": {"from": iso_utc(trip.departed_at), "to": iso_utc(to)}, "basis": BASIS,
                "classifier_version": result.classifier_version, "hint": HINT, "columns": list(COLUMNS),
                "minutes": summary(trip, result.segments, region.ports, zone)})
            counts["written"] += 1
    return counts


def _units(text: str) -> int:
    """UTF-16 code units, as JavaScript counts them (no encoding, so lone surrogates are fine)."""
    return sum(2 if ord(c) > 0xFFFF else 1 for c in text)


def _label(x, lo: int, hi: int) -> tuple[dict | None, str | None]:
    """A proposed label normalised, or the reason it is refused (labels.ts ``addLabel``, plus the export window)."""
    if not isinstance(x, dict):
        return None, "not an object"
    extra = sorted(set(x) - {"started_at", "ended_at", "label", "basis"})
    if extra:
        return None, f"unknown field {extra[0]}"
    if not all(isinstance(x.get(k), str) and ISO.match(x[k]) for k in ("started_at", "ended_at")):
        return None, "started_at and ended_at must be ISO UTC times"
    try:   # the pattern passes 2026-13-45T10:00Z; the calendar does not
        s, e = _ms(x["started_at"]), _ms(x["ended_at"])
    except ValueError:
        return None, "started_at and ended_at must be ISO UTC times"
    if e - s < MIN_LABEL_MS:
        return None, "a label covers at least one minute"
    if x.get("label") not in LABELS:
        return None, f"label must be one of {', '.join(LABELS)}"
    basis = x["basis"].strip() if isinstance(x.get("basis"), str) else ""
    if not 2 <= _units(basis) <= MAX_BASIS:   # the Worker's JavaScript .length: UTF-16 code units
        return None, f"basis is required (2 to {MAX_BASIS} characters)"
    if s < lo or e > hi:
        return None, "the range must fall within the trip's export window"
    return {"started_at": iso_utc(s), "ended_at": iso_utc(e), "label": x["label"], "basis": basis}, None


def check(entries, exports: Path) -> tuple[list[dict], list[str]]:
    """Request bodies for valid entries, and every error by entry position (never by trip id)."""
    bodies, errors, seen = [], [], set()
    for n, entry in enumerate(entries if isinstance(entries, list) else [entries], 1):
        where = f"entry {n}"
        if not isinstance(entry, dict) or set(entry) - {"trip_id", "labeller", "labels"}:
            errors.append(f"{where}: an object with trip_id, labeller and labels only")
            continue
        tid, labeller, labels = entry.get("trip_id"), entry.get("labeller"), entry.get("labels")
        if not isinstance(tid, str) or not TRIP_ID.fullmatch(tid) or tid in seen:
            errors.append(f"{where}: trip_id must be 32 hex characters, once per file")
            continue
        seen.add(tid)
        if not isinstance(labeller, str) or not LABELLER.fullmatch(labeller):
            errors.append(f"{where}: labeller must be agent:<name>")
            continue
        if not isinstance(labels, list) or len(labels) > MAX_LABELS:
            errors.append(f"{where}: labels must be a list of at most {MAX_LABELS} labels")
            continue
        if not labels:   # a withdrawal of that agent's labels on the trip
            bodies.append({"trip_id": tid, "labeller": labeller, "labels": []})
            continue
        try:
            window = json.loads((exports / f"{tid}.json").read_text(encoding="utf-8"))["window"]
            lo, hi = _ms(window["from"]), _ms(window["to"])
        except (OSError, ValueError, KeyError, TypeError):
            errors.append(f"{where}: no export file for this trip in the exports directory")
            continue
        found = len(errors)
        done = []
        for k, x in enumerate(labels, 1):
            label, error = _label(x, lo, hi)
            if error:
                errors.append(f"{where} label {k}: {error}")
            else:
                done.append((label, k))
        done.sort(key=lambda x: x[0]["started_at"])
        errors += [f"{where}: labels {j} and {k} overlap" for (a, j), (b, k) in zip(done, done[1:])
                   if b["started_at"] < a["ended_at"]]
        if len(errors) == found:
            bodies.append({"trip_id": tid, "labeller": labeller, "labels": [x for x, _ in done]})
    return bodies, errors


def refusal(text: str) -> str:
    """A Worker error reduced to its HTTP status, ``labels[i]`` and a reason class: the body can hold trip times."""
    status = re.search(r"HTTP (\d{3})", text)
    index = re.search(r"labels\[(\d+)\]", text)
    lower = text.lower()
    reason = ("overlap" if "overlap" in lower else "window" if "within the trip" in lower or "window" in lower
              else "not found" if status and status[1] == "404" else "validation" if status else "transport")
    return (f"the Worker refused the labels ({f'HTTP {status[1]}' if status else 'no response'}, {reason}"
            + (f", labels[{index[1]}]" if index else "") + ")")


def import_labels(path: Path, worker=None, exports: Path | None = None) -> dict:
    """Check the file; post each trip unless ``worker`` is None (a dry run). A failed local check posts nothing;
    a Worker refusal stops at that trip, with the trips before it imported (a re-run replaces them)."""
    path = Path(path)
    bodies, errors = check(json.loads(path.read_text(encoding="utf-8")), Path(exports or path.parent))
    if errors:
        raise ValueError("; ".join(errors))
    for posted, body in enumerate(bodies if worker is not None else ()):
        try:
            worker.post("labels", body)
        except WorkerError as error:
            raise WorkerError(f"{refusal(str(error))} at entry {posted + 1}; {posted} of {len(bodies)} trips posted "
                              "before it; fix and re-run: each post replaces that agent's labels") from None
    return {"trips": len(bodies), "labels": sum(len(b["labels"]) for b in bodies),
            "posted": 0 if worker is None else len(bodies)}


def read_verdict(text: str) -> Verdict:
    """The reviewer's verdict: approver (as ``agent:<name>``), batch number and ``{key: (decision, commitment)}``.

    Refuses a verdict without exactly one BATCH line, a decision line without its commitment, a key decided
    twice, a REJECT without a reason, counts that differ from its decision lines, or no decision at all.
    Errors never quote the text."""
    decisions, batch = {}, []
    for n, line in enumerate(text.splitlines(), 1):
        line = line.strip()
        if not line:
            continue
        found = VERDICT_LINE.fullmatch(line)
        if found:
            key, decision, reason = found["key"], found["decision"], (found["reason"] or "").strip()
            if key in decisions:
                raise ValueError(f"verdict line {n}: a key decided twice")
            if decision == "REJECT" and not reason:
                raise ValueError(f"verdict line {n}: a REJECT needs its reason")
            decisions[key] = (decision, found["commit"])
            continue
        found = VERDICT_BATCH.fullmatch(line)
        if not found:
            raise ValueError(f"verdict line {n}: neither '<KEY> <commitment> APPROVE|REJECT [reason]' nor the BATCH line")
        batch.append(found)
    if len(batch) != 1:
        raise ValueError("the verdict needs exactly one 'BATCH <n> approver=<name> approved=<k> rejected=<m>' line")
    counts = [sum(1 for d, _ in decisions.values() if d == kind) for kind in ("APPROVE", "REJECT")]
    if not decisions or counts != [int(batch[0]["approved"]), int(batch[0]["rejected"])]:
        raise ValueError("the verdict's BATCH counts differ from its decision lines")
    approver = "agent:" + re.sub(r"[^A-Za-z0-9._-]", "-", batch[0]["approver"])
    if not LABELLER.fullmatch(approver):
        raise ValueError("the verdict's approver is not a usable agent name")
    return Verdict(approver, int(batch[0]["batch"]), decisions)


def approve_check(entries, verdict: Verdict | None = None) -> tuple[list[dict], list[str]]:
    """Request bodies for ``label approve`` and every error by entry position (never by trip id or time).

    Each entry: ``{trip_id, labeller: "agent:<proposer>", approver: "agent:<other>", labels: [{started_at,
    ended_at, label}]}``, the exact set the approver reviewed (the Worker approves it only if the proposer's
    labels on the trip are exactly that set). With ``verdict`` (``read_verdict``) each label also carries its
    ``review_key``, and the file must be bound to that verdict: its approver, exactly its APPROVEd keys, and
    for each key the payload whose ``review_commitment`` (verdict batch, key, trip id, span, label) is the
    commitment the reviewer approved."""
    bodies, errors, seen, keys = [], [], set(), []
    fields = {"started_at", "ended_at", "label"} | ({"review_key"} if verdict else set())
    for n, entry in enumerate(entries if isinstance(entries, list) else [entries], 1):
        where = f"entry {n}"
        if not isinstance(entry, dict) or set(entry) != {"trip_id", "labeller", "approver", "labels"}:
            errors.append(f"{where}: an object with trip_id, labeller, approver and labels only")
            continue
        tid, labeller, approver, labels = (entry[k] for k in ("trip_id", "labeller", "approver", "labels"))
        if not isinstance(tid, str) or not TRIP_ID.fullmatch(tid) or tid in seen:
            errors.append(f"{where}: trip_id must be 32 hex characters, once per file")
            continue
        seen.add(tid)
        if not all(isinstance(x, str) and LABELLER.fullmatch(x) for x in (labeller, approver)):
            errors.append(f"{where}: labeller and approver must be agent:<name>")
            continue
        if approver == labeller:
            errors.append(f"{where}: the approver must be a different agent from the labeller")
            continue
        if verdict and approver != verdict.approver:
            errors.append(f"{where}: the approver must be the verdict's approver")
            continue
        if not isinstance(labels, list) or not 1 <= len(labels) <= MAX_LABELS:
            errors.append(f"{where}: labels must list 1 to {MAX_LABELS} reviewed labels")
            continue
        done = []
        for k, x in enumerate(labels, 1):
            try:
                if not isinstance(x, dict) or set(x) != fields or x["label"] not in LABELS \
                        or not all(isinstance(x[t], str) and ISO.match(x[t]) for t in ("started_at", "ended_at")):
                    raise ValueError
                label = {"started_at": iso_utc(_ms(x["started_at"])), "ended_at": iso_utc(_ms(x["ended_at"])),
                         "label": x["label"]}
            except (ValueError, KeyError):
                errors.append(f"{where} label {k}: started_at, ended_at (ISO UTC) and a known label only"
                              + (", with its review_key" if verdict else ""))
                continue
            if verdict:
                key = x["review_key"]
                decided = verdict.decisions.get(key) if isinstance(key, str) else None
                if decided is None or decided[0] != "APPROVE":
                    errors.append(f"{where} label {k}: its review_key is not an APPROVEd key of the verdict")
                elif review_commitment(verdict.batch, key, tid, label) != decided[1]:
                    errors.append(f"{where} label {k}: its trip, span or label is not the payload the reviewer "
                                  "approved (commitment differs)")
                keys.append(key)
            done.append(label)
        if len(done) == len(labels):
            bodies.append({"trip_id": tid, "labeller": labeller, "approver": approver, "labels": done})
    if verdict and not errors:
        approved = {key for key, (decision, _) in verdict.decisions.items() if decision == "APPROVE"}
        if len(keys) != len(set(keys)):
            errors.append("a review_key is used twice")
        elif set(keys) != approved:
            errors.append(f"{len(approved - set(keys))} APPROVEd label(s) of the verdict are missing from the file")
    return bodies, errors


def approve_labels(path: Path, worker=None, verdict: Path | None = None) -> dict:
    """Check the file (bound to the reviewer's ``verdict`` file when given); post each trip's approval unless
    ``worker`` is None (a dry run). Posting needs the verdict. A failed check posts nothing; a Worker refusal
    stops at that trip (the earlier approvals stand; a re-run gets 409 for them)."""
    if worker is not None and verdict is None:
        raise ValueError("posting needs --verdict, the independent reviewer's verdict for this exact set")
    decided = None if verdict is None else read_verdict(Path(verdict).read_text(encoding="utf-8"))
    bodies, errors = approve_check(json.loads(Path(path).read_text(encoding="utf-8")), decided)
    if errors:
        raise ValueError("; ".join(errors))
    approved = 0
    for posted, body in enumerate(bodies if worker is not None else ()):
        try:
            approved += int(worker.post("labels/approve", body).get("approved") or 0)  # type: ignore[union-attr]
        except WorkerError as error:
            raise WorkerError(f"{refusal(str(error))} at entry {posted + 1}; {posted} of {len(bodies)} trips approved "
                              "before it") from None
    return {"trips": len(bodies), "labels": sum(len(b["labels"]) for b in bodies),
            "approved": approved, "posted": 0 if worker is None else len(bodies)}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="python -m skippercast.fleet.ais label", description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    ex = sub.add_parser("export", help="write a minute-by-minute summary of each unlabelled trip")
    ex.add_argument("--region", required=True)
    ex.add_argument("--source", choices=sorted(STORES), help="raw store to read (default: the region's ais.source)")
    ex.add_argument("--from", dest="start", type=date.fromisoformat, help="first region-local day of departures")
    ex.add_argument("--to", dest="end", type=date.fromisoformat, help="last region-local day (inclusive)")
    ex.add_argument("--out", required=True, help="directory under <FLEET_VAR>/<region>/ais (or an absolute one under FLEET_VAR)")
    im = sub.add_parser("import", help="check a proposed-labels file and post it to the Worker")
    im.add_argument("file")
    im.add_argument("--exports", help="the export files' directory (default: the proposals file's own)")
    im.add_argument("--dry-run", action="store_true", help="check only; no Worker call")
    ap = sub.add_parser("approve", help="post a second agent's approval of reviewed agent label sets")
    ap.add_argument("file")
    ap.add_argument("--verdict", help="the independent reviewer's verdict file (needed to post)")
    ap.add_argument("--dry-run", action="store_true", help="check only; no Worker call")
    args = parser.parse_args(argv)
    try:
        if args.command == "approve":
            if not args.dry_run and args.verdict is None:
                raise ValueError("posting needs --verdict, the independent reviewer's verdict for this exact set")
            counts = approve_labels(Path(args.file), None if args.dry_run else job_worker("use --dry-run to check only"),
                                    None if args.verdict is None else Path(args.verdict))
        elif args.command == "import":
            counts = import_labels(Path(args.file), None if args.dry_run else job_worker("use --dry-run to check only"),
                                   args.exports)
        else:
            if (args.start is None) != (args.end is None) or (args.start and args.end < args.start):
                parser.error("--from and --to go together, --to on or after --from")
            region = load_region(args.region)
            zone = ZoneInfo(region.timezone)
            window = None if args.start is None else tuple(
                round(datetime.combine(d, dtime(0), zone).timestamp() * 1000) for d in (args.start, args.end + timedelta(days=1)))
            counts = export(region, args.out, source=args.source, window=window)
    except (FleetConfigError, WorkerError, ValueError, OSError) as error:
        print(f"fleet ais label: {error}", file=sys.stderr)
        return 2
    print(json.dumps(counts, sort_keys=True))
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
