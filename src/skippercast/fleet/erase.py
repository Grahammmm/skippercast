"""``python -m skippercast.fleet erase --region CA``: clear erased boats from the files on the box.

The Worker erases a boat from the database and opens one job per store it cannot reach
(``server/fleet/erase.ts`` ``OUTSIDE``). Every ``ais process`` run fetches the do-not-collect list, and while
a job for the box is open it clears each store below, looks again, and posts a receipt for a store in which
the second look finds nothing. Only a GitHub job has the identity the Worker asks for, so by hand on the box
this command works with ``--all`` or ``--feeds``, with the copy of the list the last ``ais process`` run left. A store that cannot be read (an archive disk
that is not mounted, a locked file) gives no receipt, so the erase stays open and the next run tries again.

The box never learns a name: a boat is found by hashing what the files hold and comparing with the list
(``do_not_collect``). So the same command clears a box restored from its own backup: ``--all`` does it with no job open.
Pictures and PDFs cannot be searched: those under ``osint/`` are a person's job (``box-papers``).

==================  =========================================================================================
``box-ais``         all of ``ais/``: raw day files (the listener's, Open Waters', the backfill's and its day records),
                    ``state.sqlite``, ``watch.json``, labelled trips under ``validation/``. Every season the
                    processor holds is then built again, so the map cells no longer count the boat.
``box-archive``     ``$SKIPPERCAST_FLEET_ARCHIVE/<region>`` and ``<region>-backfill``
``box-registry``    ``runs/``, ``inputs/``, ``confirmations/``, the page cache, the practice registry, and every other
                    file of the region or under ``osint/`` that is in no store of its own
``box-private-map`` all of ``grounds/``: daily counts and their copies, boat pages, and the zone maps built from them (removed; the next
                    ``grounds zones`` run builds them again)
``box-schedules``   ``schedule-evidence/``
==================  =========================================================================================

``--feeds DIR`` clears a checkout of the ``data`` branch or a copy of the feed storage the same way; a person
puts the files back and records that receipt in the admin. Output is counts only: no name, number or path of a boat.
"""
from __future__ import annotations

import argparse
from contextlib import closing
import csv
import fcntl
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
from typing import Any, Callable, Iterable

from . import do_not_collect
from .do_not_collect import DoNotCollect, DoNotCollectError

__all__ = ["STORES", "clear", "main", "run", "scrub_json", "scrub_sqlite"]

SETTLE_SECONDS = 5.0   # longer than the listener's batch: rows it had queued under the old list are on disk before the first look
_DROP = object()
_SIDECARS = ("-wal", "-shm", "-journal")
_TEXT = {".md", ".log", ".txt", ".html"}


# ---------------------------------------------------------------- one file

def _write(path: Path, text: str) -> None:
    from .ingest import _atomic_output
    with _atomic_output(path, lambda fd: os.fdopen(fd, "w", encoding="utf-8", newline="")) as handle:
        handle.write(text)


def _scrub(value: Any, listed: DoNotCollect) -> tuple[Any, int]:
    """``value`` without the list items and fields that hold a listed boat, and how many went."""
    if isinstance(value, list):
        kept = [v for v in value if not listed.mentions(v) and not (isinstance(v, dict) and listed.refuses_row(v))]
        return kept, len(value) - len(kept)
    if isinstance(value, dict):
        out, gone = {}, 0
        for k, v in value.items():
            if listed.mentions(k) or (not isinstance(v, (dict, list)) and listed.mentions(v)):
                gone += 1
                continue
            out[k], n = _scrub(v, listed) if isinstance(v, (dict, list)) else (v, 0)
            gone += n
        return out, gone
    return value, 0


def scrub_json(path: Path, listed: DoNotCollect, dry: bool) -> int:
    """A JSON or JSON-lines file; a file named after a boat, or that is one boat's record, goes whole."""
    text = path.read_text(encoding="utf-8")
    lines = path.suffix == ".jsonl"
    rows = [json.loads(line) for line in text.splitlines() if line.strip()] if lines else json.loads(text)
    if listed.mentions(path.stem) or (isinstance(rows, dict) and listed.refuses_row(rows)):
        if not dry:
            path.unlink()
        return 1
    kept, gone = _scrub(rows, listed)
    if gone and not dry:
        _write(path, "".join(json.dumps(r, sort_keys=True, ensure_ascii=False) + "\n" for r in kept) if lines
               else json.dumps(kept, indent=1, sort_keys=True, ensure_ascii=False) + "\n")
    return gone


def scrub_csv(path: Path, listed: DoNotCollect, dry: bool) -> int:
    rows = list(csv.reader(io.StringIO(path.read_text(encoding="utf-8-sig"), newline="")))
    kept = [r for i, r in enumerate(rows) if i == 0 or not listed.mentions(r)]
    if len(kept) != len(rows) and not dry:
        out = io.StringIO(newline="")
        csv.writer(out, lineterminator="\n").writerows(kept)
        _write(path, out.getvalue())
    return len(rows) - len(kept)


def _loads(text: str) -> Any:
    try:
        return json.loads(text) if text[:1] in "[{\"" else text
    except ValueError:
        return text


def scrub_sqlite(path: Path, listed: DoNotCollect, dry: bool) -> int:
    """Every row with a listed value in any text or MMSI column, and every row of a trip that had one.

    Columns are read as distinct values, so a day of positions costs one look per vessel. A static report that
    names the boat gives away an MMSI the list does not have yet: that vessel's rows in the file go too."""
    gone = 0
    with closing(sqlite3.connect(path.resolve().as_uri() + ("?mode=ro" if dry else "?mode=rw"), uri=True, timeout=60)) as db:
        tables = {t: {c[1]: (c[2] or "").upper() for c in db.execute(f'PRAGMA table_info("{t}")')}
                  for (t,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")}
        hits: dict[tuple[str, str], list] = {}
        radios, trips = set(), set()
        for table, columns in tables.items():
            for column, kind in columns.items():
                if kind not in ("TEXT", "") and not column.endswith("mmsi"):
                    continue
                found = [v for (v,) in db.execute(f'SELECT DISTINCT "{column}" FROM "{table}" WHERE "{column}" IS NOT NULL')
                         if listed.mentions(f"{v:09d}" if isinstance(v, int) and column.endswith("mmsi") else _loads(v) if isinstance(v, str) else v)]
                for v in found:
                    if "mmsi" in columns and column != "mmsi":
                        radios.update(m for (m,) in db.execute(f'SELECT DISTINCT mmsi FROM "{table}" WHERE "{column}"=?', (v,)))
                    if "trip_id" in columns:
                        trips.update(t for (t,) in db.execute(f'SELECT DISTINCT trip_id FROM "{table}" WHERE "{column}"=?', (v,)))
                if found:
                    hits[(table, column)] = found
        for table, columns in tables.items():
            for column, values in (("mmsi", radios), ("trip_id", trips)):
                if column in columns and values:
                    hits[(table, column)] = list({*hits.get((table, column), ()), *values})
        if dry:
            return sum(db.execute(f'SELECT COUNT(*) FROM "{t}" WHERE "{c}"=?', (v,)).fetchone()[0] for (t, c), vs in hits.items() for v in vs)
        if hits:
            db.execute("PRAGMA secure_delete=ON")
            with db:
                for (table, column), values in hits.items():
                    gone += sum(db.execute(f'DELETE FROM "{table}" WHERE "{column}"=?', (v,)).rowcount for v in values)
            db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            db.execute("VACUUM")   # the old pages, not only the rows
    return gone


def scrub_file(path: Path, listed: DoNotCollect, dry: bool) -> int:
    """One file by its kind. A file nobody can read is an error, never a clean file."""
    if path.name.endswith(_SIDECARS) or path.name.startswith("."):
        return 0
    if path.suffix in (".sqlite", ".sqlite3", ".db"):
        return scrub_sqlite(path, listed, dry)
    if path.suffix in (".json", ".jsonl", ".geojson"):
        return scrub_json(path, listed, dry)
    if path.suffix == ".csv":
        return scrub_csv(path, listed, dry)
    if path.suffix in _TEXT:
        text = path.read_text(encoding="utf-8", errors="replace")
        if listed.mentions(path.stem) or listed.in_page(text.encode()):
            if not dry:
                path.unlink()
            return 1
    return 0


def _files(*folders: Path) -> Iterable[Path]:
    for folder in folders:
        if folder.is_dir():
            yield from sorted(p for p in folder.rglob("*") if p.is_file() and not p.is_symlink())


def _all(paths: Iterable[Path], listed: DoNotCollect, dry: bool) -> int:
    gone = 0
    for path in paths:
        try:
            gone += scrub_file(path, listed, dry)
        except FileNotFoundError:   # retention or a finished run removed it meanwhile
            continue
    return gone


def _rest(paths: Iterable[Path], listed: DoNotCollect, dry: bool) -> int:
    """Files people and older runs left. One that is not what its name says is read as plain text; naming the boat, it goes whole."""
    gone = 0
    for path in paths:
        try:
            if path.suffix in (".sqlite", ".sqlite3", ".db", ".json", ".jsonl", ".geojson", ".csv", *_TEXT):
                try:
                    gone += scrub_file(path, listed, dry)
                    continue
                except (ValueError, sqlite3.DatabaseError):
                    pass
            if not path.name.startswith(".") and not path.name.endswith(_SIDECARS) and (listed.mentions(path.stem) or listed.in_page(path.read_bytes())):
                gone += 1
                if not dry:
                    path.unlink()
        except FileNotFoundError:
            continue
    return gone


def _empty(folder: Path, dry: bool) -> int:
    """Delete every file in a cache of pages; it is fetched again when needed."""
    files = list(_files(folder))
    for path in files if not dry else ():
        path.unlink(missing_ok=True)
    return len(files)


# ---------------------------------------------------------------- the stores

def _ais(root: Path, listed: DoNotCollect, dry: bool) -> int:
    ais, checks = root / "ais", root / "ais" / "validation"
    if not dry:   # first what is built from the boat's rows, so a run that dies halfway leaves no result without its cause
        if (ais / "state.sqlite").is_file():
            _rebuild(ais / "state.sqlite", root.name)
        if checks.is_dir() and _all(checks.glob("*.json"), listed, True):
            for name in ("report.json", "report.md"):   # measured over the boat's trips too
                (checks / name).unlink(missing_ok=True)
    known = (ais / "raw", ais / "open-waters", ais / "backfill")
    gone = _all(_files(*known), listed, dry)
    for name in ("state.sqlite", "watch.json"):
        if (ais / name).is_file():
            gone += scrub_file(ais / name, listed, dry)
    # A labelling worksheet has a trip id and no number to find the boat by: they all go, and are exported again.
    sheets = [p for p in ais.rglob("*.json") if p.stem == _sheet(p)] if ais.is_dir() else []
    gone += len(sheets)
    for path in sheets if not dry else ():
        path.unlink()
    for path in checks.glob("*.sqlite") if checks.is_dir() else ():   # one labelled trip each
        if scrub_sqlite(path, listed, True):
            gone += 1
            if not dry:
                path.unlink()
    gone += _all(checks.glob("*.json"), listed, dry) if checks.is_dir() else 0
    own = {ais / "state.sqlite", ais / "watch.json"}
    return gone + _rest((p for p in _files(ais) if p not in own and not any(f in p.parents for f in (*known, checks)) and (not dry or p not in sheets)), listed, dry)


def _sheet(path: Path) -> str | None:
    """The trip id of a labelling worksheet (``ais/label.py`` ``export``), or None for any other file."""
    if not re.fullmatch(r"[0-9a-f]{32}", path.stem):
        return None
    doc = json.loads(path.read_text(encoding="utf-8"))
    return doc.get("trip_id") if isinstance(doc, dict) and "minutes" in doc else None


def _rebuild(state_path: Path, region: str) -> None:
    """Every season's cells are sent again, whole, by the processor run that follows (process.push_aggregates)."""
    from .ais.process import State, aggregate
    from .config import load_region
    module = aggregate.AggregateParams.from_region(load_region(region)).module
    with closing(sqlite3.connect(state_path)) as db:
        seasons = [s for (s,) in db.execute("SELECT DISTINCT season FROM events UNION SELECT DISTINCT season FROM cells")]
    state = State(state_path)
    try:
        for season in seasons:
            state.start_aggregate_rebuild(season, module)
    finally:
        state.close()


def _archive(root: Path, listed: DoNotCollect, dry: bool) -> int:
    from .ais.archive import ENV, LOCK, STORES as KEPT
    configured = os.environ.get(ENV, "").strip()
    if not configured:
        return 0   # this box keeps no archive
    base = Path(configured).expanduser()
    if not base.is_dir():
        raise OSError("the archive disk is not there")
    gone = 0
    for folder in (base / (root.name + suffix) for _source, suffix in KEPT.values()):
        if not folder.is_dir():
            continue
        with open(folder / LOCK, "a") as lock:   # never while an archive run copies a day
            fcntl.flock(lock, fcntl.LOCK_EX)
            gone += _all(folder.glob("*.sqlite"), listed, dry)
    return gone


def _practice(var: Path) -> Path:
    """Staging runs keep their own directory (docs/operations/runbooks/fleet-registry.md)."""
    return var.with_name(var.name + "-staging")


def _registry(root: Path, listed: DoNotCollect, dry: bool) -> int:
    gone = 0
    for var in (root.parent, _practice(root.parent)):
        home = var / root.name
        found = _all(_files(home / "runs", home / "inputs", home / "confirmations"), listed, dry)
        database = var / "staging" / f"{root.name}.sqlite"
        found += scrub_sqlite(database, listed, dry) if database.is_file() else 0
        # Reports, reviews and whatever else was left in the region's folder; the other stores clear their own.
        theirs = [home / name for name in ("runs", "inputs", "confirmations", "http-cache", "ais", "grounds", "schedule-evidence")]
        found += _rest((p for p in _files(home, var / "osint") if not any(f in p.parents for f in theirs)
                        and p.name not in ("do-not-collect.json", "do-not-collect.lock")), listed, dry)
        # A cached page names the boat in its text, where hashes cannot find every spelling: the cache goes whole.
        gone += found + _empty(home / "http-cache", dry)
    return gone


def _private_map(root: Path, listed: DoNotCollect, dry: bool) -> int:
    grounds, slugs = root / "grounds", set()
    if not grounds.is_dir():
        return 0
    maps = [p for p in grounds.glob("zones*") if p.is_dir()]   # and the copies kept before a new one was built
    if not dry and _private_map(root, listed, True):   # the maps first: a run that dies after them finds the counts again
        for folder in maps:
            _empty(folder, False)
    # A boat page's file name can carry the site's suffix ("sea-example-sh"); only the count rows say whose it is, so it goes first.
    for path in grounds.rglob("counts-*.jsonl"):
        rows = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
        slugs |= {r["boat_slug"] for r in rows if r.get("boat_slug") and listed.refuses_row(r)}
    gone = 0
    for path in grounds.rglob("*.json") if slugs else ():   # boat pages, and any other table by the site's name of the boat
        try:
            known = json.loads(path.read_text(encoding="utf-8"))
        except ValueError:
            continue
        if isinstance(known, dict) and slugs & known.keys():
            gone += len(slugs & known.keys())
            if not dry:
                _write(path, json.dumps({k: v for k, v in known.items() if k not in slugs}, indent=1, sort_keys=True) + "\n")
    cache = grounds / "http-cache"
    return gone + _rest((p for p in _files(grounds) if cache not in p.parents and not any(m in p.parents for m in maps)), listed, dry) + _empty(cache, dry)


def _schedules(root: Path, listed: DoNotCollect, dry: bool) -> int:
    return _all(_files(root / "schedule-evidence"), listed, dry)


STORES: dict[str, Callable[[Path, DoNotCollect, bool], int]] = {
    "box-ais": _ais, "box-archive": _archive, "box-registry": _registry, "box-private-map": _private_map, "box-schedules": _schedules}


def clear(root: Path, listed: DoNotCollect, stores: Iterable[str]) -> dict[str, dict]:
    """Clear each store and look again. ``remaining`` is null when the store could not be read."""
    out = {}
    for store in stores:
        try:
            removed = STORES[store](root, listed, False)
            out[store] = {"removed": removed, "remaining": STORES[store](root, listed, True)}
        except (OSError, ValueError, sqlite3.Error) as error:
            out[store] = {"removed": 0, "remaining": None, "error": type(error).__name__}
    return out


def run(region: str, worker: Any, *, var: Path | None = None, everything: bool = False, settle: float = SETTLE_SECONDS,
        sleep: Callable[[float], None] = time.sleep) -> dict:
    """Fetch the list; while a box job is open (or ``everything``) clear the stores and post the receipts."""
    from .runs import fleet_var
    var = Path(var) if var is not None else fleet_var()
    listed, open_jobs = do_not_collect.sync(region, worker, var)
    practice = _practice(var)   # there is one list for all regions; a practice run of any of them needs it
    for name in {region, *(p.name for p in practice.glob("[A-Z][A-Z]"))} if practice.is_dir() else ():
        do_not_collect.add(name, listed.keys, practice)
    jobs = [j for j in open_jobs if j.get("store") in STORES]
    result: dict[str, Any] = {"listed": len(listed.keys), "open": len(jobs), "receipts": 0}
    if not listed or not (jobs or everything):
        return result
    sleep(settle)
    result["stores"] = clear(var / region, listed, STORES if everything else sorted({j["store"] for j in jobs}))
    receipts = [{"erasure_id": j["erasure_id"], "store": j["store"], "removed": done["removed"], "remaining": 0}
                for j in jobs if (done := result["stores"][j["store"]])["remaining"] == 0]
    if receipts:
        result["receipts"] = int(worker.post("erasures", {"receipts": receipts}).get("done", 0))
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m skippercast.fleet erase", description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--region", required=True)
    parser.add_argument("--all", action="store_true", dest="everything", help="clear every store on the box, with no job open (after the box is restored)")
    parser.add_argument("--feeds", type=Path, help="only clear the feed files under this folder, with the box's copy of the list")
    args = parser.parse_args(argv)
    if not re.fullmatch(r"[A-Z]{2}", args.region):
        parser.error("--region is two capital letters")
    try:
        if args.feeds:
            if not args.feeds.is_dir():
                parser.error("--feeds is not a folder")
            listed = do_not_collect.load(args.region)
            removed = _all(_files(args.feeds), listed, False)
            result: dict[str, Any] = {"feeds": {"removed": removed, "remaining": _all(_files(args.feeds), listed, True)}}
        elif "ACTIONS_ID_TOKEN_REQUEST_URL" not in os.environ:   # by hand on the box: no identity, so no fetch and no receipt
            if not args.everything:
                raise ValueError("only the fleet-ais job can fetch the list and send receipts; start that job, or add --all to clear this box with the list it has")
            from .runs import fleet_var
            result = {"stores": clear(fleet_var() / args.region, do_not_collect.load(args.region), STORES)}
        else:
            from .ais.process import Worker, WorkerError
            from .sinks import worker_base
            try:
                result = run(args.region, Worker(worker_base()), everything=args.everything)
            except WorkerError as error:
                raise OSError(str(error)) from None
    except (DoNotCollectError, OSError, ValueError, sqlite3.Error) as error:
        print(f"fleet erase: {error}", file=sys.stderr)
        return 2
    print(json.dumps(result, sort_keys=True))
    left = [s["remaining"] for s in (result.get("stores") or {"feeds": result.get("feeds", {"remaining": 0})}).values()]
    return 0 if all(n == 0 for n in left) else 1
