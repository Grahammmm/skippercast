"""``python -m skippercast.fleet erase --region CA``: clear erased boats from the files on the box.

The Worker erases a boat from the database and opens one job per store it cannot reach
(``server/fleet/erase.ts`` ``OUTSIDE``). Every ``ais process`` run fetches the do-not-collect list, and while
a job for the box names its region it clears each store below, looks again, and posts a receipt for that region for a
store in which the second look finds nothing. Only a GitHub job has the identity the Worker asks for, so by hand on the box
this command works with ``--all`` or ``--feeds``, with the copy of the list the last ``ais process`` run left. A store that cannot be read (an archive disk
that is not mounted, a locked file) gives no receipt, so the erase stays open and the next run tries again.

The box never learns a name: a boat is found by hashing what the files hold and comparing with the list
(``do_not_collect``). So the same command clears a box restored from its own backup: ``--all`` does it with no job open.
Pictures and PDFs cannot be searched: those under ``osint/`` are a person's job (``box-papers``).

**What goes.** A JSON record, a table row or a CSV row goes when its own fields say the boat (``DoNotCollect.whose``: a listed number, or
a listed name and no number at all) and no record of another boat stands in it, at any depth (``_another``, the one check for every kind of
file). In another boat's row only the name goes. In a text (a note, a log, a page) only the name and the numbers go, wherever they stand:
no line, no section and no file. In doubt, too, only they go, and the rest is for a person.

**A person's list** is ``<FLEET_VAR>/<region>/erase-by-hand.json`` (0600), with the path of each file, how many places it has, and the lines of
a text that lost the name (``[erased boat]`` stands there now). A file is on it from before it changes until somebody has signed for its store
in the admin. Also on it, and left as they are: a listed name beside a number the list lacks (a namesake, or the boat under a new number?), a
name that may be part of a longer one or a common word, a file no program can search, and a file whose own name says the boat. Such a file
goes only when nothing but this boat's records was in it. They are counted in the receipt, which then clears nothing. The radio listener puts
numbers there too (``ais/store.py``): they stay until the registry has matched them to a boat.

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
from functools import partial
import io
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import sys
import time
from typing import Any, Callable, Iterable, Mapping

from . import do_not_collect
from .do_not_collect import DoNotCollect, DoNotCollectError

__all__ = ["BY_HAND", "STORES", "clear", "clear_files", "main", "run", "scrub_json", "scrub_sqlite"]

SETTLE_SECONDS = 5.0   # longer than the listener's batch: rows it had queued under the old list are on disk before the first look
BY_HAND = do_not_collect.BY_HAND
GONE = "[erased boat]"
_DROP: Any = object()
_SIDECARS = ("-wal", "-shm", "-journal")
_TEXT = {".md", ".log", ".txt", ".html"}
_PAPERS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".pdf"}
_NUMBER = re.compile(r"\d{6,7}|\d{9}|[A-Z]{3}[A-Z0-9]{9}|[0-9a-f]{32}")   # an official number, a radio number, a hull id, a registry id


# ---------------------------------------------------------------- the rule

class _Look:
    """What one look at a file found: how much of the boat goes (``gone``), how many places stay as they are for a person to decide
    (``asked``), and in how many only its name and numbers went, so that a person has to see what is left (``doubts``)."""

    def __init__(self, listed: DoNotCollect):
        self.listed, self.gone, self.asked, self.doubts = listed, 0, 0, 0

    def text(self, text: str, own: frozenset[str] = frozenset()) -> tuple[str, bool]:
        """A text without the boat, and whether it names it for certain. ``own``: names the row's own boat has too."""
        spots = [s for s in self.listed.found(text) if do_not_collect.name_norm(text[s[0]:s[1]]) not in own]
        self.asked += sum(not sure for *_, sure in spots)
        for start, end, sure in reversed(spots):
            if sure:
                text = text[:start] + GONE + text[end:]
        return text, any(sure for *_, sure in spots)

    def scrub(self, value: Any, other: bool = False, own: frozenset[str] = frozenset()) -> Any:
        """``value`` without the boat, or ``_DROP`` when it is nothing but the boat. ``other``: it is part of another boat's row."""
        if isinstance(value, list):
            kept = [self.scrub(v, other, own) for v in value]
            self.gone += sum(v is _DROP for v in kept)
            return [v for v in kept if v is not _DROP]
        if isinstance(value, Mapping):
            return self._row(value, other, own)
        if (inside := _loads(value)) is not value:   # a text that holds JSON
            new = self.scrub(inside, other, own)
            return new if new is _DROP else value if new == inside else json.dumps(new, ensure_ascii=False)
        whole = self.listed.whole(value)
        if whole == "name" and do_not_collect.name_norm(_spaced(value)) in own:
            return value
        if whole == "name" and len(re.findall(r"[^\W_]+", str(value))) == 1:
            self.asked += 1   # one word can be a fish or a place
            return value
        if whole:
            return _DROP
        if not isinstance(value, str):
            return value
        text, sure = self.text(value, own)
        self.gone += sure
        self.doubts += sure and not other   # what else that text says may be about the boat
        return text

    def _row(self, row: Mapping[str, Any], other: bool, own: frozenset[str], *, doubt: bool = False) -> Any:
        """One record. It goes when its own fields say the boat and no record of another boat stands in it. ``doubt``: it may not go."""
        whose = self.listed.whose(row)
        if whose == "listed" and not doubt and not _another(list(_nested(row)), self.listed):
            return _DROP
        if whose == "ask" and not doubt:
            self.asked += 1
            return dict(row)
        doubt = doubt or whose in ("listed", "mixed")
        self.doubts += doubt
        if whose == "other":
            other, own = True, own | self.listed.names_of(row)
        out: dict[Any, Any] = {}
        for k, v in row.items():
            key = self.listed.whole(k)
            if key and do_not_collect.name_norm(_spaced(k)) not in own:
                about = "listed" if key != "name" else self.listed.whose({**(v if isinstance(v, Mapping) else {}), "name": _spaced(k)})
                if about in ("listed", "mixed") and (key != "name" or len(re.findall(r"[^\W_]+", str(k))) > 1):
                    self.gone += 1
                    if about == "mixed" or _another(v, self.listed) or isinstance(v, str) and " " in v.strip():   # more than a value of the boat
                        self.doubts += 1
                        out[_free(out)] = self._row(v, other, own, doubt=True) if isinstance(v, Mapping) else self.scrub(v, True, own)
                    continue
                if about != "other":
                    self.asked += 1
                    out[k] = v
                    continue
            elif not key and self.listed.found(_spaced(k)):
                self.asked += 1
            new = self.scrub(v, other, own)
            if new is _DROP:
                self.gone += 1
                if (doubt or not other) and not isinstance(_loads(v), (Mapping, list)):   # not the boat's own row for certain: the row stays
                    self.doubts += not doubt
                    out[k] = None if k in do_not_collect.NUMBERS or not isinstance(v, str) else GONE if _loads(v) is v else json.dumps(GONE)
                continue
            out[k] = new
        return out


def _free(row: Mapping[str, Any]) -> str:
    """A key for what stood under the boat's name."""
    return next(k for n in range(1, len(row) + 2) if (k := GONE if n == 1 else f"{GONE} {n}") not in row)


def _nested(row: Mapping[str, Any]) -> Iterable[Any]:
    """What a record holds besides its own fields. A candidate's ``keys`` and ``facts`` say the record's own boat; what a fact holds is looked at."""
    for k, v in row.items():
        if k == "facts" and isinstance(v, list):
            yield from (x for f in v if isinstance(f, Mapping) for x in f.values())
        elif k == "keys" and isinstance(v, Mapping):
            yield from v.values()
        else:
            yield v


def _another(value: Any, listed: DoNotCollect, mine: frozenset[str] = frozenset()) -> bool:
    """True when the record of another boat stands in it, at any depth: the one question before a file, a table row or a JSON record goes.

    A text that holds JSON is opened. An ``id`` is a boat's only beside a ``slug`` or in a registry operation, and a bare ``name`` can be
    a trip's. ``mine``: radio numbers that a listed number has given away."""
    value = _loads(value)
    if isinstance(value, list):
        return any(_another(v, listed, mine) for v in value)
    if not isinstance(value, Mapping):
        return False
    row = {k: v for k, v in value.items() if not (isinstance(v, str) and k in ("name", "name_norm")) and (k != "id" or "slug" in value or value.get("op") == "vessel.upsert")
           and not (k == "mmsi" and str(v) in mine)}
    return listed.whose(row) in ("other", "mixed") or any(_another(v, listed, mine) for v in value.values())


def _spaced(value: Any) -> str:
    return re.sub(r"[-_]+", " ", str(value))


def _ask(path: Path, listed: DoNotCollect, places: int) -> None:
    """Put the file on the list for a person, or take it off. One that lost only the name stays there until he has signed."""
    if places := places + listed.changed.get(path, (0, []))[0]:
        listed.by_hand[path] = places
    else:
        listed.by_hand.pop(path, None)


def _changing(path: Path, listed: DoNotCollect, places: int, lines: Iterable[int] = ()) -> None:
    """Right before a file loses the name and keeps the rest. A later look cannot see that, so it is on the person's list first."""
    if places:
        had = listed.changed.get(path, (0, []))
        listed.changed[path] = (had[0] + places, sorted({*had[1], *lines}))
        if listed.noting:
            listed.noting(path)


# ---------------------------------------------------------------- one file

def _write(path: Path, text: str) -> None:
    from .ingest import _atomic_output
    with _atomic_output(path, lambda fd: os.fdopen(fd, "w", encoding="utf-8", errors="surrogateescape", newline="")) as handle:
        handle.write(text)


def _remove(path: Path, listed: DoNotCollect, dry: bool) -> int:
    if not dry:
        path.unlink()
        listed.changed.pop(path, None)
    listed.by_hand.pop(path, None)
    return 1


def _nothing(value: Any) -> bool:
    """True for lists and rows with no value left in them."""
    return isinstance(value, (list, Mapping)) and all(map(_nothing, value.values() if isinstance(value, Mapping) else value))


def _named(path: Path, listed: DoNotCollect) -> bool:
    """True when a file's own name says the boat, or may say it. What is in it decides whether it goes."""
    return bool(listed.whole(path.stem) or listed.found(_spaced(path.stem)))


def scrub_json(path: Path, listed: DoNotCollect, dry: bool) -> int:
    """A JSON or JSON-lines file; one that is the boat's own record goes whole, and so does one named after it with nothing else in it."""
    text = path.read_text(encoding="utf-8")
    lines = path.suffix == ".jsonl"
    rows = [json.loads(line) for line in text.splitlines() if line.strip()] if lines else json.loads(text)
    look, named = _Look(listed), _named(path, listed)
    kept = look.scrub(rows)
    if kept is _DROP or named and look.gone and not look.asked and not look.doubts and _nothing(kept):
        return _remove(path, listed, dry)
    if look.gone and not dry:
        _changing(path, listed, look.doubts)
        _write(path, "".join(json.dumps(r, sort_keys=True, ensure_ascii=False) + "\n" for r in kept) if lines
               else json.dumps(kept, indent=1, sort_keys=True, ensure_ascii=False) + "\n")
    _ask(path, listed, look.asked + named)
    return look.gone


def scrub_csv(path: Path, listed: DoNotCollect, dry: bool) -> int:
    rows = list(csv.reader(io.StringIO(path.read_text(encoding="utf-8-sig"), newline="")))
    look, kept, named = _Look(listed), [], _named(path, listed)
    head = [] if not rows or any(listed.whole(c) or listed.found(c) for c in rows[0]) else rows[0]   # else the first row is a boat
    for n, row in enumerate(rows):
        if n == 0 and head:
            kept.append(row)
            continue
        fields: dict[str, str] = {}
        for i, cell in enumerate(row):
            field = re.sub(r"[^a-z0-9]+", "_", head[i].lower()).strip("_") if i < len(head) else ""
            fields[field if field and field not in fields else f"column {i}"] = cell
        if listed.whose(fields) is None and any(_NUMBER.fullmatch(c.strip()) and not listed.whole(c) for c in row) and any(
                listed.whole(c) == "name" or listed.found(c) for c in row) and not any(listed.whole(c) == "number" for c in row):
            look.asked += 1   # a number in a column we don't know
            kept.append(row)
            continue
        new = look.scrub(fields)
        if new is _DROP:
            look.gone += 1
        else:
            kept.append(["" if new.get(f) is None else new[f] for f in fields])
    if named and look.gone and not look.asked and not look.doubts and len(kept) == bool(head):
        return _remove(path, listed, dry)   # only the boat's rows were in it
    if look.gone and not dry:
        out = io.StringIO(newline="")
        csv.writer(out, lineterminator="\n").writerows(kept)
        _changing(path, listed, look.doubts)
        _write(path, out.getvalue())
    _ask(path, listed, look.asked + named)
    return look.gone


def scrub_text(path: Path, listed: DoNotCollect, dry: bool) -> int:
    """A note, a log or a page: the boat's name and numbers go wherever they stand, and nothing else does. A person sees what is left."""
    body, named, look = path.read_bytes(), _named(path, listed), _Look(listed)
    if b"\0" in body[:1000]:
        _ask(path, listed, 1)   # no program can search it
        return 0
    text, kept, lines = body.decode("utf-8", "surrogateescape"), [], []   # a byte that is no UTF-8 is written back as it was
    for n, line in enumerate(text.split("\n"), 1):
        new, sure = look.text(line)
        kept.append(new)
        lines += [n] * sure
    new = "\n".join(kept)
    look.asked += sum("\n" in new[a:b] for a, b, _ in listed.found(new))   # a name broken over two lines, or the end of one and the start of the next
    if not look.asked and re.match(r"\s*<(?:!doctype|html)\b", text, re.I) and listed.in_page(new.encode("utf-8", "surrogateescape")):
        look.asked += 1   # what makes a collector refuse a page still stands in it
    if lines and not dry:
        _changing(path, listed, len(lines), lines)
        _write(path, new)
    _ask(path, listed, look.asked + named)
    return len(lines)


def _loads(text: Any) -> Any:
    """The list, row or quoted text that a text holds as JSON; else the value itself."""
    if isinstance(text, str) and text.lstrip()[:1] in ("[", "{", '"'):
        try:
            return json.loads(text)
        except ValueError:
            pass
    return text


def scrub_sqlite(path: Path, listed: DoNotCollect, dry: bool, own: bool = False) -> int:
    """The boat's rows, every row of a trip that had one, and its name in the rows of others. ``own``: a file of one boat, which goes when it is empty.

    Columns are read as distinct values, so a day of positions costs one look per vessel; only the rows with a value that says
    something about a listed boat are then judged one by one, each as the dict of its columns (``_Look._row``). A row with a listed number
    beside a radio number the list does not have yet gives that number away: that vessel's rows in the file go too, except one in which
    another boat's record stands. A name alone does not."""
    look = _Look(listed)
    with closing(sqlite3.connect(path.resolve().as_uri() + ("?mode=ro" if dry else "?mode=rw"), uri=True, timeout=60)) as db:
        tables = {t: db.execute(f'PRAGMA table_info("{t}")').fetchall()
                  for (t,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()}
        radios, trips, changes, stays = set(), set(), [], {t: set() for t in tables}

        def key(table: str) -> list[str]:
            return [c[1] for c in sorted(tables[table], key=lambda c: c[5]) if c[5]] or ["rowid"]

        def rows(table: str, where: str, args: tuple) -> list[tuple[tuple, dict[str, Any]]]:
            n = len(key(table))
            return [(r[:n], dict(zip([c[1] for c in tables[table]], r[n:]))) for r in db.execute(f'SELECT {", ".join(_q(k) for k in key(table))}, * FROM "{table}" WHERE {where}', args).fetchall()]

        def change(table: str, ident: tuple, row: dict[str, Any], new: dict[str, Any]) -> None:
            """The row keeps its place. A column that tells rows apart gets a value of its own, or stays when it is a number."""
            unique = {c for _, name, one, *_ in db.execute(f'PRAGMA index_list("{table}")').fetchall() if one for _, _, c in db.execute(f'PRAGMA index_info("{name}")').fetchall()} | set(key(table))
            put = {}
            for _, c, kind, required, *_ in tables[table]:
                value = new.get(c)
                if c in new and value == row[c]:
                    continue
                if c in unique and (not isinstance(row[c], str) or c in do_not_collect.NUMBERS):
                    look.asked += 1
                    continue
                put[c] = f"{GONE} {secrets.token_hex(4)}" if c in unique else value if value is not None or not required else 0 if "INT" in (kind or "").upper() else "" if _loads(row[c]) is row[c] else "null"
            if put:
                where = " AND ".join(f"{_q(k)} IS ?" for k in key(table))
                changes.append((f'UPDATE "{table}" SET {", ".join(f"{_q(c)}=?" for c in put)} WHERE {where}', (*put.values(), *ident)))
            stays[table].add(ident)
        for table, info in tables.items():
            seen = set()
            for column, kind in ((c[1], (c[2] or "").upper()) for c in info):
                if kind not in ("TEXT", "") and not column.endswith("mmsi") and column not in do_not_collect.NUMBERS:
                    continue
                for (v,) in db.execute(f'SELECT DISTINCT "{column}" FROM "{table}" WHERE "{column}" IS NOT NULL').fetchall():
                    if column == "mmsi":
                        if listed.whole(str(v)):
                            radios.add(v)
                        continue
                    if not _says(_loads(f"{v:09d}" if isinstance(v, int) else v), listed):
                        continue
                    for ident, row in rows(table, f'"{column}"=?', (v,)):
                        if ident in seen or row.get("mmsi") in radios:
                            continue
                        seen.add(ident)
                        new = look.scrub(row)
                        if new is _DROP:
                            changes.append((f'DELETE FROM "{table}" WHERE {" AND ".join(f"{_q(k)} IS ?" for k in key(table))}', ident))
                            radios.update({row["mmsi"]} if row.get("mmsi") is not None else ())
                            trips.update({row["trip_id"]} if row.get("trip_id") is not None else ())
                        elif new != row:
                            change(table, ident, row, new)
        for table, info in tables.items():   # the trips of a radio number, also where a table knows only the trip
            if {"mmsi", "trip_id"} <= {c[1] for c in info}:
                trips.update(t for v in radios for (t,) in db.execute(f'SELECT DISTINCT trip_id FROM "{table}" WHERE mmsi=? AND trip_id IS NOT NULL', (v,)))
        mine, by_radio = frozenset(map(str, radios)), []
        for table, info in tables.items():
            texts = [c[1] for c in info if (c[2] or "").upper() in ("TEXT", "")]
            may = " OR ".join([*(f"substr(ltrim({_q(c)}),1,1) IN ('[','{{','\"')" for c in texts), *(f"{_q(c[1])} IS NOT NULL" for c in info if c[1] in (*do_not_collect.NUMBERS - {"mmsi"}, "subject_id"))]) or "0"
            for column, v in ((c, v) for c, vs in (("mmsi", radios), ("trip_id", trips)) if any(i[1] == c for i in info) for v in vs):
                for ident, row in rows(table, f'"{column}"=? AND ({may})', (v,)):   # a row that can say another boat too
                    if ident not in stays[table] and _another({k: x for k, x in row.items() if k != "mmsi"}, listed, mine):
                        change(table, ident, row, {**look._row(row, False, frozenset(), doubt=True), **({"mmsi": None} if "mmsi" in row else {})})
                if stays[table]:
                    changes += [(f'DELETE FROM "{table}" WHERE {" AND ".join(f"{_q(k)} IS ?" for k in key(table))}', ident) for ident, _ in rows(table, f'"{column}"=?', (v,)) if ident not in stays[table]]
                else:
                    by_radio.append((table, column, v))
        if dry:
            gone = len(changes) + sum(db.execute(f'SELECT COUNT(*) FROM "{t}" WHERE "{c}"=?', (v,)).fetchone()[0] for t, c, v in by_radio)
        else:
            gone = 0
            if changes or by_radio:
                _changing(path, listed, look.doubts)
                db.execute("PRAGMA secure_delete=ON")
                with db:
                    gone += sum(db.execute(sql, args).rowcount for sql, args in changes)
                    gone += sum(db.execute(f'DELETE FROM "{t}" WHERE "{c}"=?', (v,)).rowcount for t, c, v in by_radio)
                if gone:
                    db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                    db.execute("VACUUM")   # the old pages, not only the rows
        empty = gone and not look.asked and not look.doubts and not any(db.execute(f'SELECT 1 FROM "{t}" LIMIT 1').fetchone() for t in tables)
    named = _named(path, listed)
    if (named or own) and empty and not dry:   # only the boat's rows were in it
        for side in _SIDECARS:
            path.with_name(path.name + side).unlink(missing_ok=True)
        return gone + _remove(path, listed, dry)
    _ask(path, listed, look.asked + named)
    return gone


def _q(column: str) -> str:
    return column if column == "rowid" else f'"{column}"'


def _says(value: Any, listed: DoNotCollect) -> bool:
    if isinstance(value, Mapping):
        return any(_says(k, listed) or _says(v, listed) for k, v in value.items())
    if isinstance(value, list):
        return any(_says(v, listed) for v in value)
    return bool(listed.whole(value) or isinstance(value, str) and listed.found(value))


def scrub_file(path: Path, listed: DoNotCollect, dry: bool) -> int:
    """One file by its kind. A file nobody can read is an error or a person's job, never a clean file."""
    if path.name.endswith(_SIDECARS) or path.name.startswith(".") or path.suffix == ".lock":
        return 0
    if path.suffix in (".sqlite", ".sqlite3", ".db"):
        return scrub_sqlite(path, listed, dry)
    if path.suffix in (".json", ".jsonl", ".geojson"):
        return scrub_json(path, listed, dry)
    if path.suffix == ".csv":
        return scrub_csv(path, listed, dry)
    if path.suffix in _PAPERS and "osint" in path.parts:
        return 0   # box-papers
    return scrub_text(path, listed, dry)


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


def clear_files(paths: Iterable[Path], listed: DoNotCollect, dry: bool) -> int:
    """Files people and older runs left. One that is not what its name says is read as plain text."""
    gone = 0
    for path in paths:
        try:
            try:
                gone += scrub_file(path, listed, dry)
            except (ValueError, sqlite3.DatabaseError):
                gone += scrub_text(path, listed, dry)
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
        gone += scrub_sqlite(path, listed, dry, own=True)
    gone += _all(checks.glob("*.json"), listed, dry) if checks.is_dir() else 0
    own = {ais / "state.sqlite", ais / "watch.json"}
    return gone + clear_files((p for p in _files(ais) if p not in own and not any(f in p.parents for f in (*known, checks)) and (not dry or p not in sheets)), listed, dry)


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
        found += clear_files((p for p in _files(home, var / "osint") if not any(f in p.parents for f in theirs)
                        and p.name not in ("do-not-collect.json", BY_HAND)), listed, dry)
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
        slugs |= {r["boat_slug"] for r in rows if r.get("boat_slug") and listed.whose(r) == "listed"}
    gone = 0
    for path in grounds.rglob("*.json") if slugs else ():   # boat pages, and any other table by the site's name of the boat
        try:
            known = json.loads(path.read_text(encoding="utf-8"))
        except ValueError:
            continue
        if isinstance(known, dict) and (its := slugs & known.keys()):
            gone += len(its)
            if not dry:
                more = [known[k] for k in sorted(its) if _another(known[k], listed)]   # another boat's record stands in the entry: only the name goes
                _changing(path, listed, len(more))
                _write(path, json.dumps({**{k: v for k, v in known.items() if k not in its}, **{f"{GONE} {n}": v for n, v in enumerate(more, 1)}}, indent=1, sort_keys=True) + "\n")
    cache = grounds / "http-cache"
    return gone + clear_files((p for p in _files(grounds) if cache not in p.parents and not any(m in p.parents for m in maps)), listed, dry) + _empty(cache, dry)


def _schedules(root: Path, listed: DoNotCollect, dry: bool) -> int:
    return _all(_files(root / "schedule-evidence"), listed, dry)


STORES: dict[str, Callable[[Path, DoNotCollect, bool], int]] = {
    "box-ais": _ais, "box-archive": _archive, "box-registry": _registry, "box-private-map": _private_map, "box-schedules": _schedules}


def _watched(root: Path) -> frozenset[int]:
    """Radio numbers the registry has matched to a boat: a listed name on one of them is a namesake's (``ais/store.py``)."""
    from .ais.watch import WatchFileError, read_watch
    try:
        return frozenset(read_watch(root / "ais" / "watch.json", root.name).watched)
    except WatchFileError:
        return frozenset()


def _entry(listed: DoNotCollect, store: str, path: Path, places: int) -> dict[str, Any]:
    changed, lines = listed.changed.get(path, (0, []))
    return {"store": store, "path": str(path), "places": places, **({"changed": changed} if changed else {}), **({"lines": lines} if lines else {})}


def _by_hand(root: Path, keep: Callable[[dict], bool], new: Iterable[dict] = ()) -> None:
    """The list for a person: which file of which store, how many places in it, and the lines of a text that lost the name. ``keep``: which old entries stay."""
    do_not_collect.by_hand(root / BY_HAND, files=[*(f for f in do_not_collect.files_by_hand(root / BY_HAND) if keep(f)), *new], matched=_watched(root))


def _note(root: Path, store: str, listed: DoNotCollect, path: Path) -> None:
    _by_hand(root, lambda f: f["path"] != str(path), [_entry(listed, store, path, listed.changed[path][0])])


def _begin(root: Path, listed: DoNotCollect) -> None:
    """Files that lost only the name in an earlier run stay on the list: nothing in them says so any more."""
    listed.changed = {Path(f["path"]): (int(f["changed"]), list(f.get("lines") or ())) for f in do_not_collect.files_by_hand(root / BY_HAND) if f.get("changed")}


def clear(root: Path, listed: DoNotCollect, stores: Iterable[str]) -> dict[str, dict]:
    """Clear each store and look again. ``remaining`` is null when the store could not be read; ``undecided`` places wait for a person."""
    out, places = {}, {}
    listed.watched = _watched(root)
    _begin(root, listed)
    for store in stores:
        listed.noting = partial(_note, root, store, listed)
        try:
            removed = STORES[store](root, listed, False)
            listed.by_hand.clear()
            out[store] = {"removed": removed, "remaining": STORES[store](root, listed, True), "undecided": sum(listed.by_hand.values())}
            places[store] = dict(listed.by_hand)
        except (OSError, ValueError, sqlite3.Error) as error:
            out[store] = {"removed": 0, "remaining": None, "undecided": 0, "error": type(error).__name__}
    # A store that could not be read keeps what was on the list for it.
    _by_hand(root, lambda f: f.get("store") not in places, [_entry(listed, store, p, n) for store, found in places.items() for p, n in sorted(found.items())])
    return out


def run(region: str, worker: Any, *, var: Path | None = None, everything: bool = False, settle: float = SETTLE_SECONDS,
        sleep: Callable[[float], None] = time.sleep) -> dict:
    """Fetch the list; while a box job for this region is open (or ``everything``) clear the stores and post this region's receipts."""
    from .runs import fleet_var
    var = Path(var) if var is not None else fleet_var()
    listed, open_jobs = do_not_collect.sync(region, worker, var)
    practice = _practice(var)   # there is one list for all regions; a practice run of any of them needs it
    for name in {region, *(p.name for p in practice.glob("[A-Z][A-Z]"))} if practice.is_dir() else ():
        do_not_collect.add(name, listed.keys, practice)
    jobs = [j for j in open_jobs if j.get("store") in STORES and region in (j.get("regions") or ())]
    result: dict[str, Any] = {"listed": len(listed.keys), "open": len(jobs), "receipts": 0}
    if radios := do_not_collect.by_hand(var / region / BY_HAND):
        result["radios"] = len(radios)   # numbers a person still has to decide about
    waits = {j.get("store") for j in open_jobs if region in (j.get("regions") or (region,))}
    _by_hand(var / region, lambda f: f.get("store") in waits)   # the files of any other store are signed for
    if not listed or not (jobs or everything):
        return result
    sleep(settle)
    result["stores"] = clear(var / region, listed, STORES if everything else sorted({j["store"] for j in jobs}))
    receipts = [{"erasure_id": j["erasure_id"], "store": j["store"], "region": region, "removed": done["removed"], "remaining": 0, "undecided": done["undecided"]}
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
            files, home = [p for p in _files(args.feeds) if ".git" not in p.parts], do_not_collect.list_path(args.region).parent
            _begin(home, listed)
            listed.noting = partial(_note, home, "feed-history", listed)
            removed = _all(files, listed, False)
            listed.by_hand.clear()
            result: dict[str, Any] = {"feeds": {"removed": removed, "remaining": _all(files, listed, True), "undecided": sum(listed.by_hand.values())}}
            _by_hand(home, lambda f: f.get("store") != "feed-history", [_entry(listed, "feed-history", p, n) for p, n in sorted(listed.by_hand.items())])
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
    looks = [*(result.get("stores") or {}).values(), *([result["feeds"]] if "feeds" in result else [])]
    return 0 if all(s["remaining"] == 0 and not s["undecided"] for s in looks) else 1
