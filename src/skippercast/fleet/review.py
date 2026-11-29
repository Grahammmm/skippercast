"""Agent-decided registry reviews (#3879): ``python -m skippercast.fleet review decide <file.json> --verdict <verdict.md>``.

``python -m skippercast.fleet review export --region <id> --out <file.json>`` (a registry data job: it needs the job
identity) writes the region's OPEN reviews of the agent-decidable kinds (``GET /api/fleet/jobs/reviews/open``, every
page) to an owner-only file for the proposing agent, and prints counts by kind only.

G delegated the registry review kinds merge, mmsi, class, fact-conflict, change, vanished and scope to agents
(2026-11-28): one agent PROPOSES a decision, a DIFFERENT model approves or rejects it blind to the proposer's
score, and only the approved decisions are posted, by the review-decision job, to ``POST
/api/fleet/jobs/reviews/decide`` (``server/fleet/admin/reviews.ts`` ``decideAgentFleetReview``; it records them
as decided_by ``agent (G delegated 2026-11-28):<approver>``, refuses every other kind and any decision that would
change a listed vessel, and an admin can reverse each one).

The file is a list of at most 25 entries ``{id, proposer: "agent:<name>", approver: "agent:<other>", review_key,
decision: {action, vessel_id?, mmsi?, vessel_class?, status?, note?}}``. Each decision names explicitly what it
writes (``same-vessel``/``set-mmsi``/``set-class``/``set-status`` a ``vessel_id``; ``set-mmsi``/``reject-mmsi`` a
nine-digit ``mmsi``; ``set-class`` a ``vessel_class``; ``set-status`` a ``status``), so the Worker's defaults from
the review's own proposal never decide what the reviewer did not see; a field the action does not use is refused.
``reject-mmsi`` names its ``vessel_id`` whenever the review has a subject vessel (the Worker's agent path refuses
it otherwise and never fills it in) and omits it only for a review without one. Class and status values are
checked against the Worker's own lists, so every locally detectable refusal stops the batch before its first post.

Posting needs ``--verdict``, the reviewer's verdict in the label approval's format (``label.read_verdict``): one
``<KEY> <commitment> APPROVE`` or ``<KEY> <commitment> REJECT <reason>`` line per reviewed decision and one ``BATCH
<n> approver=<name> approved=<k> rejected=<m>`` line. The file must then hold exactly the verdict's APPROVEd keys,
once each, every approver must be the verdict's, and each entry's ``decision_commitment(batch, key, id, proposer,
decision)`` must equal the commitment the reviewer approved, so a review id, proposer or decision changed after the
review is refused before anything is posted. ``review_key`` is checked and dropped before posting. ``--dry-run``
checks only (no verdict needed). A failed check posts nothing; a Worker refusal stops at that entry (the earlier
decisions stand; a re-run repeats them harmlessly). Output and errors are counts and entry positions only, never
review ids, vessel ids or MMSIs.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile

from .ais.label import LABELLER, Verdict, read_verdict
from .ais.process import Worker, WorkerError
from .ops import ENUMS
from .sinks import worker_base

__all__ = ["ACTIONS", "AGENT_KINDS", "MAX_ENTRIES", "check", "decide", "decision_commitment", "export", "main"]

MAX_ENTRIES, MAX_NOTE = 25, 2000
EXPORT_PAGES = 100   # the Worker's pages hold 50 reviews: an export reads at most 5,000
HEX32 = re.compile(r"^[0-9a-f]{32}$")
REGION = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?$")   # a regions/<id> name, as the Worker's
# The kinds an agent may decide (server/fleet/admin/reviews.ts AGENT_REVIEW_KINDS); the only kinds reviews/open lists.
AGENT_KINDS = ("merge", "mmsi", "class", "fact-conflict", "change", "vanished", "scope")
MMSI = re.compile(r"^[0-9]{9}$")   # ASCII digits only, as the Worker's /^\d{9}$/
DECISION_SALT = "skippercast-fleet-registry-review-v1"
# action -> the fields it must name (REQUIRED) and may name (ALLOWED); reviews.ts decideFleetReview.
REQUIRED = {"same-vessel": ("vessel_id",), "new-vessel": (), "set-mmsi": ("vessel_id", "mmsi"),
            "reject-mmsi": ("mmsi",), "set-class": ("vessel_id", "vessel_class"),
            "set-status": ("vessel_id", "status"), "confirm": (), "dismiss": ()}
ACTIONS = tuple(REQUIRED)
OPTIONAL = {"reject-mmsi": ("vessel_id",)}
FIELDS = ("action", "vessel_id", "mmsi", "vessel_class", "status", "note")
ENTRY = {"id", "proposer", "approver", "review_key", "decision"}
# The values the Worker accepts (server/fleet/registry.ts FLEET_ENUMS = ops.ENUMS), checked here too so that a
# locally detectable refusal stops the whole batch before its first post.
VALUES = {"vessel_class": ENUMS["vessel_class"], "status": ENUMS["vessel_status"]}


def _units(text: str) -> int:
    """UTF-16 code units, as the Worker's JavaScript ``.length`` counts them."""
    return sum(2 if ord(c) > 0xFFFF else 1 for c in text)


def decision_commitment(batch: int, key: str, review_id: str, proposer: str, decision: dict) -> str:
    """The reviewed decision's commitment: 32 hex characters of SHA-256 over a salt of its own (a label
    commitment never matches), the batch, the review key, the review id, the proposer and the decision as
    canonical JSON (sorted keys, no spaces). The blind packet shows it; the reviewer copies it onto its line."""
    canonical = json.dumps(decision, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    fields = (DECISION_SALT, str(int(batch)), key, review_id, proposer, canonical)
    return hashlib.sha256("\n".join(fields).encode("utf-8")).hexdigest()[:32]


def _decision(x) -> tuple[dict | None, str | None]:
    """The decision as posted, or the reason it is refused (never quoting a value)."""
    if not isinstance(x, dict):
        return None, "decision must be an object"
    if set(x) - set(FIELDS):   # never quoted: a field name is caller text and could carry an id
        return None, f"decision has a field other than {', '.join(FIELDS)}"
    action = x.get("action")
    if not isinstance(action, str) or action not in REQUIRED:
        return None, f"action must be one of {', '.join(ACTIONS)}"
    needed, allowed = REQUIRED[action], REQUIRED[action] + OPTIONAL.get(action, ())
    for name in ("vessel_id", "mmsi", "vessel_class", "status"):
        if name in x and name not in allowed:
            return None, f"{name} is not used by {action}"
        if name in needed and name not in x:
            return None, f"{action} must name its {name}"
        if name in x and not isinstance(x[name], str):
            return None, f"{name} must be a string"
    if "vessel_id" in x and not HEX32.fullmatch(x["vessel_id"]):
        return None, "vessel_id must be 32 hex characters"
    if "mmsi" in x and not MMSI.fullmatch(x["mmsi"]):
        return None, "mmsi must be 9 digits"
    for name, allowed_values in VALUES.items():
        if name in x and x[name] not in allowed_values:
            return None, f"{name} must be one of {', '.join(allowed_values)}"
    if "note" in x and (not isinstance(x["note"], str) or _units(x["note"]) > MAX_NOTE):
        return None, f"note must be text of at most {MAX_NOTE} characters"
    return {k: x[k] for k in FIELDS if k in x}, None


def check(entries, verdict: Verdict | None = None) -> tuple[list[dict], list[str]]:
    """Request bodies for the valid entries and every error by entry position. With ``verdict`` the file must be
    bound to it: its approver, exactly its APPROVEd keys, and each entry's commitment."""
    if not isinstance(entries, list):
        return [], ["the file must be a list of decisions"]
    if not 1 <= len(entries) <= MAX_ENTRIES:
        return [], [f"a batch holds 1 to {MAX_ENTRIES} decisions"]
    bodies, errors, ids, keys = [], [], set(), []
    for n, entry in enumerate(entries, 1):
        where = f"entry {n}"
        if not isinstance(entry, dict) or set(entry) != ENTRY:
            errors.append(f"{where}: an object with id, proposer, approver, review_key and decision only")
            continue
        rid, proposer, approver, key = (entry[k] for k in ("id", "proposer", "approver", "review_key"))
        if not isinstance(rid, str) or not HEX32.fullmatch(rid) or rid in ids:
            errors.append(f"{where}: id must be a review id (32 hex characters), once per file")
            continue
        ids.add(rid)
        if not all(isinstance(a, str) and LABELLER.fullmatch(a) for a in (proposer, approver)):
            errors.append(f"{where}: proposer and approver must be agent:<name>")
            continue
        if proposer == approver:
            errors.append(f"{where}: the approver must be a different agent from the proposer")
            continue
        if not isinstance(key, str) or not key:
            errors.append(f"{where}: review_key must name the packet's key")
            continue
        decision, error = _decision(entry["decision"])
        if error or decision is None:
            errors.append(f"{where}: {error}")
            continue
        if verdict:
            decided = verdict.decisions.get(key)
            if approver != verdict.approver:
                errors.append(f"{where}: the approver must be the verdict's approver")
                continue
            if decided is None or decided[0] != "APPROVE":
                errors.append(f"{where}: its review_key is not an APPROVEd key of the verdict")
                continue
            if decision_commitment(verdict.batch, key, rid, proposer, decision) != decided[1]:
                errors.append(f"{where}: its review, proposer or decision is not the one the reviewer approved "
                              "(commitment differs)")
                continue
        keys.append(key)
        bodies.append({"id": rid, "proposer": proposer, "approver": approver, "decision": decision})
    if len(keys) != len(set(keys)):
        errors.append("a review_key is used twice")
    elif verdict and not errors:
        approved = {k for k, (d, _) in verdict.decisions.items() if d == "APPROVE"}
        missing = approved - set(keys)
        if missing:
            errors.append(f"{len(missing)} APPROVEd decision(s) of the verdict are missing from the file")
    return bodies, errors


def _job_worker(where: str = "posting runs in the review-decision job; use --dry-run to check only") -> Worker:
    if not all(os.environ.get(k) for k in ("ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN")):
        raise WorkerError(f"no job token here: {where}")
    return Worker(worker_base())


def export(region: str, out: Path, worker) -> dict:
    """Write the region's open agent-decidable reviews (``GET reviews/open``, every page) to ``out`` as one JSON
    list, owner-only and replaced atomically, for the proposing agent's private use. Returns counts by kind only."""
    if not isinstance(region, str) or not REGION.fullmatch(region):
        raise ValueError("region must be a regions/<id> name")
    reviews, cursor = [], None
    for _ in range(EXPORT_PAGES):
        page = worker.get("reviews/open", region=region, **({"cursor": cursor} if cursor else {}))
        rows = page.get("reviews") if isinstance(page, dict) else None
        if not isinstance(rows, list) or not all(isinstance(r, dict) for r in rows):
            raise WorkerError("reviews/open: unexpected answer")
        reviews.extend(rows)
        # The Worker ends the queue with an explicit null and names a next page with a non-empty string; anything
        # else (no "next", false, 0, "") is a malformed answer, never a complete queue.
        if "next" not in page or not (page["next"] is None or (isinstance(page["next"], str) and page["next"])):
            raise WorkerError("reviews/open: unexpected page cursor; nothing written")
        cursor = page["next"]
        if cursor is None:
            break
    else:
        raise WorkerError(f"reviews/open: more than {EXPORT_PAGES} pages; nothing written")
    if any(r.get("region") != region for r in reviews):
        raise WorkerError("reviews/open: a review of another region; nothing written")
    ids = [r.get("id") for r in reviews]
    if not all(isinstance(i, str) and HEX32.fullmatch(i) for i in ids) or len(set(ids)) != len(ids):
        raise WorkerError("reviews/open: a review without a unique id; nothing written")
    if any(r.get("kind") not in AGENT_KINDS or r.get("status") != "open" for r in reviews):
        raise WorkerError("reviews/open: a review that is not open or not agent-decidable; nothing written")
    out = Path(out)
    fd, tmp = tempfile.mkstemp(prefix=".reviews-open-", dir=out.parent)   # mode 0600
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(reviews, handle, ensure_ascii=False, sort_keys=True)
        os.replace(tmp, out)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise
    by_kind: dict[str, int] = {}
    for r in reviews:
        by_kind[r["kind"]] = by_kind.get(r["kind"], 0) + 1
    return {"reviews": len(reviews), "by_kind": dict(sorted(by_kind.items()))}


def decide(path: Path, worker=None, verdict: Path | None = None) -> dict:
    """Check the file (bound to ``verdict`` when given) and post each decision unless ``worker`` is None (a dry
    run). Posting needs the verdict."""
    if worker is not None and verdict is None:
        raise ValueError("posting needs --verdict, the independent reviewer's verdict for this exact batch")
    decided = None if verdict is None else read_verdict(Path(verdict).read_text(encoding="utf-8"))
    bodies, errors = check(json.loads(Path(path).read_text(encoding="utf-8")), decided)
    if errors:
        raise ValueError("; ".join(errors))
    counts = {"decisions": len(bodies), "posted": 0, "decided": 0, "repeated": 0}
    for n, body in enumerate(bodies, 1):
        if worker is None:   # a dry run
            break
        try:
            answer = worker.post("reviews/decide", body)
        except WorkerError as error:
            status = re.search(r"HTTP (\d{3})", str(error))
            raise WorkerError(f"the Worker refused entry {n} ({f'HTTP {status[1]}' if status else 'no response'}); "
                              f"{n - 1} of {len(bodies)} decisions posted before it") from None
        counts["posted"] += 1
        counts["repeated" if isinstance(answer, dict) and answer.get("repeated") else "decided"] += 1
    return counts


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="python -m skippercast.fleet review", description=(__doc__ or "").splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    dec = sub.add_parser("decide", help="post reviewer-approved agent decisions on registry reviews")
    dec.add_argument("file")
    dec.add_argument("--verdict", help="the independent reviewer's verdict file (needed to post)")
    dec.add_argument("--dry-run", action="store_true", help="check only; no Worker call")
    exp = sub.add_parser("export", help="write a region's open agent-decidable reviews to a private file")
    exp.add_argument("--region", required=True)
    exp.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    if args.command == "export":
        try:
            counts = export(args.region, Path(args.out), _job_worker("the review export runs in a registry data job"))
        except OSError:   # never the path or the system's message
            print("fleet review: cannot write the export file", file=sys.stderr)
            return 2
        except (WorkerError, ValueError) as error:
            print(f"fleet review: {error}", file=sys.stderr)
            return 2
        print(json.dumps(counts, sort_keys=True))
        return 0
    try:
        if not args.dry_run and args.verdict is None:
            raise ValueError("posting needs --verdict, the independent reviewer's verdict for this exact batch")
        counts = decide(Path(args.file), None if args.dry_run else _job_worker(),
                        None if args.verdict is None else Path(args.verdict))
    except OSError:   # never the path or the system's message: both can name private files
        print("fleet review: cannot read the decision file or the verdict", file=sys.stderr)
        return 2
    except (WorkerError, ValueError) as error:
        print(f"fleet review: {error}", file=sys.stderr)
        return 2
    print(json.dumps(counts, sort_keys=True))
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
