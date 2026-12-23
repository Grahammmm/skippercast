"""``python -m skippercast.fleet erase --region CA``: clear erased boats from the files on the box.

The Worker erases a boat from the database and opens one job per store it cannot reach
(``server/fleet/erase.ts`` ``OUTSIDE``). Every ``ais process`` run fetches the do-not-collect list, and while
a job for the box names its region it clears each store below, looks again, and posts a receipt for that region for a
store in which the second look finds nothing. Only a GitHub job has the identity the Worker asks for, so by hand on the box
this command works with ``--all`` or ``--feeds``, with the copy of the list the last ``ais process`` run left. A store that cannot be read (an archive disk
that is not mounted, a locked file) gives no receipt, so the erase stays open and the next run tries again. One that is damaged, as a whole or in
part, is a file nobody can read: it can say anything of another boat, so it is on the person's list until it is mended or gone.

The box never learns a name: a boat is found by hashing what the files hold and comparing with the list
(``do_not_collect``). So the same command clears a box restored from its own backup: ``--all`` does it with no job open.
Pictures and PDFs cannot be searched: those under ``osint/`` are a person's job (``box-papers``).

**What goes.** What proves a record to be the boat's own is written down once, in ``DoNotCollect.whose``, and everything here that deletes asks
there: its id, document or hull number, or a radio number, call sign, registration or bare name that a person confirmed when he had the boat erased.
What he left open deletes nothing: it stays, and its file is on his list. When two erased boats had it, he must have said so of both. Before the first file is judged all files of the region are read once
(``look_through``): what any of them gives to another boat, or to another name, proves nothing in the others. A JSON record, a table row or a CSV row
goes when its own fields prove it and no record of another boat stands in it, at any depth (``_another``, the one check for every kind of
file). In another boat's row only the name goes. In a text (a note, a log, a page) only the name and the numbers go, wherever they stand:
no line, no section and no file. In doubt, too, only they go, and the rest is for a person.

**Another boat's data is never deleted.** A row with a radio number, call sign or registration of the boat and with another boat's id, number or
name stays with its number (``mixed``), and so do the bare rows of such a number, in every file, and of a trip with such a row. A nested record that says another boat with nothing but a name is another boat's record.
A labelling worksheet goes when its trip id is made from the boat's radio number (``_sheet``). A file goes only when it is the boat's own
record, when only the boat's records were in it, or when it is a result without any boat in it that was counted with the boat's rows.

**A person's list** is ``<FLEET_VAR>/<region>/erase-by-hand.json`` (0600), with the path of each file, how many places it has, and the lines of
a text that lost the name (``[erased boat]`` stands there now). A file is on it from before it changes until somebody has signed for its store
in the admin. Also on it, and left as they are: a number or name nobody has confirmed, a listed name beside a number the list lacks (a namesake, or the boat under a new number?), a
name that may be part of a longer one or a common word, a worksheet whose radio nobody knows, a file no program can search, and a file whose own name says the boat. Such a file
goes only when nothing but this boat's records was in it. They are counted in the receipt, which then clears nothing. The radio listener puts
numbers there too (``ais/store.py``) and deletes nothing itself: they stay until the registry has matched them to a boat.

==================  =========================================================================================
``box-ais``         all of ``ais/``: raw day files (the listener's, Open Waters', the backfill's and its day records),
                    ``state.sqlite``, ``watch.json``, labelled trips under ``validation/``. Every season the
                    processor holds is then built again, so the map cells no longer count the boat.
``box-archive``     ``$SKIPPERCAST_FLEET_ARCHIVE/<region>`` and ``<region>-backfill``
``box-registry``    ``runs/``, ``inputs/``, ``confirmations/``, the page cache (a page that names the boat loses the name; the collectors then fetch it again), the practice registry, and every other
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

__all__ = ["BY_HAND", "STORES", "clear", "clear_files", "look_through", "main", "run", "scrub_json", "scrub_sqlite"]

SETTLE_SECONDS = 5.0   # longer than the listener's batch: rows it had queued under the old list are on disk before the first look
BY_HAND = do_not_collect.BY_HAND
GONE = "[erased boat]"
_DROP: Any = object()
_SIDECARS = ("-wal", "-shm", "-journal")
_TEXT = {".md", ".log", ".txt", ".html"}
_PAPERS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".pdf"}
_BOATS = re.compile(r"(?<![\w.])(?:\d{9}|[0-9a-f]{32})(?!\w)")   # a radio number or an id: the results below hold neither
# Records inside a boat's record that have a name and are no boat.
_THINGS = frozenset("offerings offering captains captain crew operator owner port ports landing landings species region source sources method".split())


# ---------------------------------------------------------------- the rule

class _Look:
    """What one look at a file found: how much of the boat goes (``gone``), how many places stay as they are for a person to decide
    (``asked``), and in how many only its name and numbers went, so that a person has to see what is left (``doubts``)."""

    def __init__(self, listed: DoNotCollect):
        self.listed, self.gone, self.asked, self.doubts = listed, 0, 0, 0

    def places(self) -> int:
        """What a person has to look at besides the places that lost a name (``_changing``): also a record in doubt in which nothing had to go."""
        return self.asked + (0 if self.gone else self.doubts)

    def text(self, text: str, own: frozenset[str] = frozenset()) -> tuple[str, bool]:
        """A text without the boat, and whether it names it for certain. ``own``: names the row's own boat has too."""
        spots = [s for s in self.listed.found(text, proof=True) if do_not_collect.name_norm(text[s[0]:s[1]]) not in own]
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
        if whole == "number" and str(value).strip() in own:
            return value   # this boat has that number now
        if whole == "name" and do_not_collect.name_norm(_spaced(value)) in own:
            return value
        if whole and (self.listed.proves_nothing(value) or whole == "name" and len(re.findall(r"[^\W_]+", str(value))) == 1):
            self.asked += 1   # nobody has confirmed it, another boat has that number too, or one word that can be a fish or a place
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
        if whose == "ask" and self.listed.whose(_own_row(row)) == "listed":
            whose = "listed"   # the record in one of its columns has the boat's id
        if whose is None and "minutes" in row and row.get("trip_id"):
            whose = _sheet(self.listed, row)
        if whose == "listed" and not doubt and not any(_another(v, self.listed, under=k) or isinstance(_loads(v), Mapping) and _called(k, self.listed) for k, v in _nested(row)):
            return _DROP
        if whose == "ask" and not doubt:
            self.asked += 1
            return dict(row)
        if whose == "mixed" and not doubt:   # another boat has the number, or may have it: the row keeps it, and a person looks
            self.asked += 1
            other, own = True, own | self.listed.names_of(row) | {str(row[f]).strip() for f in do_not_collect.NUMBERS if row.get(f) not in (None, "")}
        doubt = doubt or whose == "listed"
        self.doubts += doubt
        if whose == "other":
            other, own = True, own | self.listed.names_of(row)
        out: dict[Any, Any] = {}
        for k, v in row.items():
            key = self.listed.whole(k)
            if key and do_not_collect.name_norm(_spaced(k)) not in own:
                about = self.listed.whose({**(v if isinstance(v, Mapping) else {}), "name": _spaced(k)}) if key == "name" else "ask" if self.listed.proves_nothing(k) else "listed"
                if about in ("listed", "mixed") and (key != "name" or len(re.findall(r"[^\W_]+", str(k))) > 1):
                    self.gone += 1
                    if about == "mixed" or _another(v, self.listed) or _prose(v):   # more than a value of the boat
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


def _prose(value: Any) -> bool:
    """True when a text of more than one word stands in it, at any depth."""
    if isinstance(value, (list, Mapping)):
        return any(map(_prose, value.values() if isinstance(value, Mapping) else value))
    return isinstance(value, str) and " " in value.strip()


def _nested(row: Mapping[str, Any]) -> Iterable[tuple[str, Any]]:
    """What a record holds besides its own fields, each under its field's name. A candidate's ``keys`` and ``facts`` say the record's own boat; what a fact holds is looked at."""
    for k, v in row.items():
        if k == "facts" and isinstance(v, list):
            yield from ((str(f.get("field") or "") if x is f.get("value") else str(n), x) for f in v if isinstance(f, Mapping) for n, x in f.items())
        elif k == "keys" and isinstance(v, Mapping):
            yield from v.items()
        else:
            yield str(k), v


def _another(value: Any, listed: DoNotCollect, mine: frozenset[str] = frozenset(), under: str = "", names: bool = True) -> bool:
    """True when the record of another boat stands in it, at any depth: the one question before a file, a table row or a JSON record goes.

    A text that holds JSON is opened. An ``id`` is a boat's only beside a ``slug`` or in a registry operation. A bare ``name`` is a boat's
    unless it is a kind of trip, or the field it stands ``under`` says that it is a trip, a person or a place. So is a key that is no field's
    name with a record under it. ``mine``: radio numbers that a listed number has given away. ``names``: false for a program's own results,
    whose keys are ports and seasons."""
    if _broken(value):
        return True   # nobody knows what it said
    value = _keyed(_loads(value), under)
    if isinstance(value, list):
        return any(_another(v, listed, mine, under, names) for v in value)
    if not isinstance(value, Mapping):
        return False
    thing = not names or re.sub(r"(?:_json|\[\])$", "", under) in _THINGS
    row = {k: v for k, v in value.items() if not (k in ("name", "name_norm") and isinstance(v, str) and (thing or do_not_collect.is_trip(v)))
           and (k != "id" or "slug" in value or value.get("op") == "vessel.upsert") and not (k == "mmsi" and str(v) in mine)}
    return listed.whose(row) in ("other", "mixed") or any(_another(v, listed, mine, str(k), names) or names and isinstance(_loads(v), Mapping) and _called(str(k), listed) for k, v in value.items())


def _keyed(value: Any, under: str) -> Any:
    """A record with the radio or document number that it stands under, as the key or as the name of the file."""
    field = {9: "mmsi", 7: "uscg_doc"}.get(len(under)) if re.fullmatch(r"\d+", under) else None
    return {field: under, **value} if field and isinstance(value, Mapping) else value


def _broken(value: Any) -> bool:
    """True for a text that begins as a JSON record or list does and cannot be read."""
    return isinstance(value, str) and bool(re.match(r'\s*(?:\{\s*"|\[\s*[\[{"])', value)) and _loads(value) is value


def _called(key: str, listed: DoNotCollect) -> bool:
    """True when a key can be the name of another boat: words with capitals or blanks, or a site's name for it; no field, date or id."""
    return bool(re.search(r"^[A-Z]| |[a-z]-[a-z]", key)) and not listed.whole(key) and not do_not_collect.is_trip(key) and not re.fullmatch(r"[0-9TZ:. -]+", key)


def _spaced(value: Any) -> str:
    return re.sub(r"[-_]+", " ", str(value))


def _ask(path: Path, listed: DoNotCollect, places: int) -> None:
    """Put the file on the list for a person, or take it off. One that lost only the name stays there until he has signed, one nobody can read until it is mended."""
    if places := places + listed.changed.get(path, (0, []))[0] or int(path in listed.unread):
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
    _ask(path, listed, look.places() + named)
    return look.gone


def _csv(path: Path, listed: DoNotCollect) -> tuple[list[str], list[list[str]]]:
    """The first row, when it has the names of the columns and no boat, and the other rows. Raises for a file that is cut off or has a row of
    another length: one open quote makes one value of all the rows behind it."""
    try:
        rows = list(csv.reader(io.StringIO(path.read_text(encoding="utf-8-sig"), newline=""), strict=True))
    except csv.Error as error:
        raise ValueError(str(error)) from None
    if len({len(row) for row in rows if row}) > 1:
        raise ValueError("rows of different lengths")
    head = [] if not rows or any(listed.whole(c) or listed.found(c) for c in rows[0]) else rows[0]
    return head, rows[bool(head):]


def _cells(head: list[str], row: list[str]) -> dict[str, str]:
    fields: dict[str, str] = {}
    for i, cell in enumerate(row):
        field = re.sub(r"[^a-z0-9]+", "_", head[i].lower()).strip("_") if i < len(head) else ""
        fields[field if field and field not in fields else f"column {i}"] = cell
    return fields


def scrub_csv(path: Path, listed: DoNotCollect, dry: bool) -> int:
    look, named, (head, rows) = _Look(listed), _named(path, listed), _csv(path, listed)
    kept = [head] if head else []
    for row in rows:
        fields = _cells(head, row)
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
    _ask(path, listed, look.places() + named)
    return look.gone


def scrub_text(path: Path, listed: DoNotCollect, dry: bool) -> int:
    """A note, a log or a page: the boat's name and numbers go wherever they stand, and nothing else does. A person sees what is left."""
    seen = (path, path.stat().st_mtime_ns, len(listed.learned))   # a cached page takes half a second to search
    if seen in listed.clean:
        return 0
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
    if not lines and path not in listed.by_hand:
        listed.clean.add(seen)
    return len(lines)


def _loads(text: Any) -> Any:
    """The list, row or quoted text that a text holds as JSON; else the value itself."""
    if isinstance(text, str) and text.lstrip()[:1] in ("[", "{", '"'):
        try:
            return json.loads(text)
        except ValueError:
            pass
    return text


def _own_row(row: Mapping[str, Any]) -> dict[str, Any]:
    """A row with the fields of the records its columns hold: whose it is may stand there (``events.row``). Not of one with a radio of its own."""
    inside = [x for v in row.values() if isinstance(v, str) and isinstance(x := _loads(v), Mapping) and str(x.get("mmsi") or row.get("mmsi")) == str(row.get("mmsi"))]
    return {k: v for x in (*inside, row) for k, v in x.items() if v is not None}


def _json_in(column: str) -> str:
    """Whether a text column holds JSON."""
    return f"substr(ltrim({_q(column)}),1,1) IN ('[','{{','\"')"


def scrub_sqlite(path: Path, listed: DoNotCollect, dry: bool, own: bool = False) -> int:
    """The boat's rows, every row of a trip that had one, and its name in the rows of others. ``own``: a file of one boat, which goes when it is empty.

    Columns are read as distinct values, so a day of positions costs one look per vessel; only the rows with a value that says
    something about a listed boat are then judged one by one, each as the dict of its columns (``_Look._row``). The bare rows of a radio number go
    when it is the boat's (``DoNotCollect.radio``), those of a trip when it had a row of the boat and none that says anything else."""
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

        def says(info: list, *more: str) -> str:
            """Which rows of a table can say a boat besides a radio number: a text that holds JSON, or one of these columns."""
            fields = {*do_not_collect.NUMBERS - {"mmsi"}, *do_not_collect.NAMES, "subject_id", *more}
            return " OR ".join([*(_json_in(c[1]) for c in info if (c[2] or "").upper() in ("TEXT", "")), *(f"{_q(c[1])} IS NOT NULL" for c in info if c[1] in fields)]) or "0"
        for table, info in tables.items():
            for (v,) in db.execute(f'SELECT DISTINCT mmsi FROM "{table}" WHERE mmsi IS NOT NULL').fetchall() if any(c[1] == "mmsi" for c in info) else ():
                look.asked += (whose := listed.radio(v)) == "ask"   # nothing says whose the bare rows are
                radios |= {v} if whose == "listed" else set()
        for table, info in tables.items():
            seen = set()
            for column, kind in ((c[1], (c[2] or "").upper()) for c in info):
                if kind not in ("TEXT", "") and not column.endswith("mmsi") and column not in do_not_collect.NUMBERS:
                    continue
                for (v,) in db.execute(f'SELECT DISTINCT "{column}" FROM "{table}" WHERE "{column}" IS NOT NULL').fetchall():
                    if column == "mmsi":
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
                            radios.update({row["mmsi"]} if row.get("mmsi") is not None and listed.radio(row["mmsi"]) == "listed" else ())
                            trips.update({row["trip_id"]} if row.get("trip_id") is not None else ())
                        elif new != row:
                            change(table, ident, row, new)
        for table, info in tables.items():   # the trips of a radio number, also where a table knows only the trip
            if {"mmsi", "trip_id"} <= {c[1] for c in info}:
                trips.update(t for v in radios for (t,) in db.execute(f'SELECT DISTINCT trip_id FROM "{table}" WHERE mmsi=? AND trip_id IS NOT NULL', (v,)))
        mine, by_radio = frozenset(map(str, radios)), []
        for v in list(trips):   # a trip that another boat ran too, or may have run: its bare rows can be that one's
            if any(listed.whose({k: x for k, x in said.items() if k != "name" or not do_not_collect.is_trip(x)}) in ("other", "mixed", "ask")
                   for table, info in tables.items() if any(c[1] == "trip_id" for c in info) for _, row in rows(table, f"trip_id=? AND ({says(info, 'mmsi')})", (v,)) if row.get("mmsi") not in radios
                   for said in (_own_row(row), *map(_loads, row.values())) if isinstance(said, Mapping)):   # and what each of its columns says
                trips.discard(v)
                look.doubts += 1   # the row that gave the trip away goes, so a later look cannot see this
        for table, info in tables.items():
            may = says(info)
            for column, v in ((c, v) for c, vs in (("mmsi", radios), ("trip_id", trips)) if any(i[1] == c for i in info) for v in vs):
                for ident, row in rows(table, f'"{column}"=? AND ({may})', (v,)):   # a row that can say another boat too
                    if ident not in stays[table] and listed.whose(row) in ("mixed", "ask"):   # it says something else too: the row stays as it is
                        look.asked += 1
                        stays[table].add(ident)
                    elif ident not in stays[table] and _another({k: x for k, x in row.items() if k != "mmsi"}, listed, mine):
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
    _ask(path, listed, (look.asked if gone else look.asked + look.doubts) + named)
    return gone


def _q(column: str) -> str:
    return column if column == "rowid" else f'"{column}"'


def _says(value: Any, listed: DoNotCollect) -> bool:
    if isinstance(value, Mapping):
        return any(_says(k, listed) or _says(v, listed) for k, v in value.items())
    if isinstance(value, list):
        return any(_says(v, listed) for v in value)
    return bool(listed.whole(value) or isinstance(value, str) and listed.found(value))


def _from_name(path: Path) -> dict[str, str]:
    """The number a file is named after: a radio or document number, or the boat's id for a profile (elsewhere such an id is a trip's)."""
    return {"vessel_id": path.stem} if path.parent.name == "profiles" and re.fullmatch(r"[0-9a-f]{32}", path.stem) else _keyed({}, path.stem)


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


def _results(files: Iterable[Path], listed: DoNotCollect) -> None:
    """Delete maps that were counted with the boat's rows and hold no boat: no radio number, no id and no record of one. Any other stays, for a person."""
    for path in files:
        try:
            text = path.read_text(encoding="utf-8")
            if not _BOATS.search(text) and not _another(json.loads(text), listed, names=False):
                path.unlink()
                continue
        except FileNotFoundError:
            continue
        except ValueError:   # not what the program writes
            pass
        _changing(path, listed, int(path not in listed.changed))


def _reports(checks: Path, region: str, listed: DoNotCollect) -> None:
    """Delete the classifier's report, which was measured over the boat's trips too, when it is exactly what the program writes. Any other stays, for a person."""
    from .ais.validate import REPORT_JSON, REPORT_MD, markdown, report
    from .config import load_region
    known, doc, ours = load_region(region), None, False
    try:
        doc = json.loads((checks / REPORT_JSON).read_text(encoding="utf-8"))
        ours = _formed(doc, report(known, checks / "no labels here"), {p.id for p in known.ports})
    except (FileNotFoundError, ValueError):
        pass
    for path, exact in ((checks / REPORT_MD, lambda text: text == markdown(doc)), (checks / REPORT_JSON, lambda text: not _BOATS.search(text))):   # the text first: only the other says whether it is ours
        if path.is_file():
            if ours and exact(path.read_text(encoding="utf-8", errors="replace")):
                path.unlink()
            else:
                _changing(path, listed, int(path not in listed.changed))


_WORD = re.compile(r"in-port|transit|drift-anchor|troll-slow|troll-pelagic|uncertain|none|unknown|agent|agent-approved|admin|all|holdout|tune|met|not met|insufficient|\d{4}-\d{2}|[cs]\d+-[0-9a-f]{16}|\d{4}-\d{2}-\d{2}T[\d:.]+Z")


def _formed(value: Any, form: Any, ports: set[str]) -> bool:
    """Whether a value has the form of a report without any trip: the same fields at every depth, and no word that the program does not write itself."""
    if isinstance(form, Mapping):
        return isinstance(value, Mapping) and (value.keys() == form.keys() and all(_formed(v, form[k], ports) for k, v in value.items()) if form else all(
            (k in ports or _WORD.fullmatch(k)) and type(v) is int for k, v in value.items()))
    if isinstance(form, list):
        return isinstance(value, list) and all(type(v) in (int, float) for v in value)
    return value == form or isinstance(value, str) and isinstance(form, str) and bool(_WORD.fullmatch(value)) or not isinstance(form, str) and (value is None or isinstance(value, (bool, int, float)))


_ISO = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z")


def _sheet(listed: DoNotCollect, sheet: Mapping[str, Any]) -> str:
    """Whose a labelling worksheet is (``ais/label.py`` ``export``). It has no number, but its trip id is made from the radio number, the
    departure and the source, so it is tried with every radio number in the files looked at. "ask": none of them makes it."""
    from .ops import id32
    at, source = str(sheet.get("departed_at")), str(sheet.get("source"))
    made = next((m for m in sorted(listed.radios) if id32(m, at, source) == sheet["trip_id"]), None) if _ISO.fullmatch(at) else None
    return "ask" if made is None else listed.radio(made)


# ---------------------------------------------------------------- what the files say, before anything is judged

def _records(path: Path, listed: DoNotCollect) -> Iterable[Any]:
    """The records of a file: JSON as it is, a CSV row or a table row as the dict of its columns. A row that only has a radio number says nothing."""
    if path.suffix in (".sqlite", ".sqlite3", ".db"):
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=60)) as db:
            for (table,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall():
                info = db.execute(f'PRAGMA table_info("{table}")').fetchall()
                known = [c[1] for c in info if c[1] in do_not_collect.NUMBERS | do_not_collect.NAMES | {"subject_id", "op", "id", "slug"} | ({"field", "value_json"} if any(c[1] == "field" for c in info) else set())]
                held = [c[1] for c in info if (c[2] or "").upper() in ("TEXT", "") and c[1] not in known]
                if "mmsi" in known:
                    yield from ({"mmsi": str(m)} for (m,) in db.execute(f'SELECT DISTINCT mmsi FROM "{table}" WHERE mmsi IS NOT NULL'))
                says = [f"{_q(c)} IS NOT NULL" for c in known if c not in ("mmsi", "id", "op", "field")] + [_json_in(c) for c in held]
                columns = known + [f"CASE WHEN {_json_in(c)} THEN {_q(c)} END" for c in held]
                for row in db.execute(f'SELECT DISTINCT {", ".join(c if c.startswith("CASE") else _q(c) for c in columns)} FROM "{table}" WHERE {" OR ".join(says)}') if says else ():
                    yield from (_own_row(whole := dict(zip(known + held, row))), whole)
    elif path.suffix == ".csv":
        head, rows = _csv(path, listed)
        yield from (_cells(head, row) for row in rows)
    elif path.suffix in (".json", ".geojson", ".jsonl") and not path.read_bytes().strip():
        return   # an empty file says nothing
    elif path.suffix == ".jsonl":
        yield from (json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip())
    elif path.suffix in (".json", ".geojson"):
        yield json.loads(path.read_text(encoding="utf-8"))


_WHO = (do_not_collect.NAMES | do_not_collect.NUMBERS | {"subject_id"}) - {"mmsi", "call_sign", "ais_call_sign", "callsign", "state_reg", "substitute_vessel"}


# The columns of a boat's row that hold what is, was or may be its own: a name there is the row's boat's too.
_ITS = frozenset(("value", "value_json", "before_json", "after_json", "candidate_json", "proposal_json", "decision_json"))


def _note(value: Any, listed: DoNotCollect, above: Mapping[str, Any] = {}, under: str = "") -> None:
    """Every record in it, at any depth. A record that does not say itself which boat it is, is the one's it stands in (``above``), or whose name
    is the key above it. That counts only against the erased boat, never for it. ``under``: the key or the file's name, which can be a boat's
    number. Raises for a text that was JSON and is damaged."""
    if _broken(value):
        raise ValueError("a damaged record")
    value = _keyed(_loads(value), under)
    if isinstance(value, list):
        for v in value:
            _note(v, listed, above, under)
    if not isinstance(value, Mapping):
        return
    says = {k: v for k, v in value.items() if k in _WHO and isinstance(v, (str, int)) and v != ""}
    listed.note({**above, **value} if above and (not says or under in _ITS and says.keys() <= do_not_collect.NAMES) else value)
    above = says if says and listed.whose(says) == "other" else {} if says else above
    for k, v in value.items():
        if isinstance(v, (Mapping, list, str)):
            _note(v, listed, {"name": str(k)} if isinstance(_loads(v), Mapping) and _called(str(k), listed) else above, str(k))


def look_through(paths: Iterable[Path], listed: DoNotCollect) -> None:
    """Read all files of an erase once before the first one is judged: a number or a name that any of them gives to another boat proves nothing in
    the others (``DoNotCollect.shared``). A file that cannot be read, or not all of it, can say so too, so until it can no such number or name is a proof."""
    listed.shared, listed.radios, listed.gives, listed.unread = set(), set(), set(), set()
    for path in paths:
        if path.name.endswith(_SIDECARS) or path.name.startswith(".") or path.suffix == ".lock" or path.name in ("do-not-collect.json", BY_HAND):
            continue
        try:
            for record in _records(path, listed):
                _note(record, listed, _from_name(path), path.stem)
        except FileNotFoundError:   # retention or a finished run removed it meanwhile
            continue
        except (OSError, ValueError, sqlite3.Error):   # locked, damaged, or a disk that fails
            listed.unread.add(path)
    listed.blind = bool(listed.unread)


def _region_files(root: Path) -> Iterable[Path]:
    """Every file that the stores of a region clear, whichever of them has a job now."""
    from .ais.archive import ENV, STORES as KEPT
    var, archive = root.parent, os.environ.get(ENV, "").strip()
    if not root.is_dir():
        yield root / "not there.sqlite"   # the same for the region itself: a copy of the feeds on another computer
    if archive and not Path(archive).expanduser().is_dir():
        yield Path(archive).expanduser() / "not there.sqlite"   # look_through: it cannot be read, so it may say another boat
    yield from _files(root, _practice(var) / root.name, var / "osint", _practice(var) / "osint")
    yield from (p for v in (var, _practice(var)) if (p := v / "staging" / f"{root.name}.sqlite").is_file())
    yield from _files(*(Path(archive).expanduser() / (root.name + suffix) for _, suffix in KEPT.values())) if archive else ()


# ---------------------------------------------------------------- the stores

def _ais(root: Path, listed: DoNotCollect, dry: bool) -> int:
    ais, checks = root / "ais", root / "ais" / "validation"
    if not dry:   # first what is built from the boat's rows, so a run that dies halfway leaves no result without its cause
        if (ais / "state.sqlite").is_file():
            _rebuild(ais / "state.sqlite", root.name)
        if checks.is_dir() and _all(checks.glob("*.json"), listed, True):
            _reports(checks, root.name, listed)
    known = (ais / "raw", ais / "open-waters", ais / "backfill")
    own = {ais / "state.sqlite", ais / "watch.json"}
    gone = _all_sheets((p for p in _files(ais) if p not in own and not any(f in p.parents for f in (*known, checks))), listed, dry)
    gone += _all(_files(*known), listed, dry)
    for name in ("state.sqlite", "watch.json"):
        if (ais / name).is_file():
            gone += scrub_file(ais / name, listed, dry)
    for path in checks.glob("*.sqlite") if checks.is_dir() else ():   # one labelled trip each
        gone += scrub_sqlite(path, listed, dry, own=True)
    gone += _all(checks.glob("*.json"), listed, dry) if checks.is_dir() else 0
    return gone + clear_files((p for p in _files(checks) if p.parent != checks or p.suffix not in (".sqlite", ".json")), listed, dry)


def _all_sheets(paths: Iterable[Path], listed: DoNotCollect, dry: bool) -> int:
    """Worksheets and whatever else was left under ``ais``. A JSON file that cannot be read can be a worksheet: it stays, for a person."""
    gone = 0
    for path in paths:
        if path.suffix in (".json", ".jsonl"):
            try:
                gone += scrub_json(path, listed, dry)
            except FileNotFoundError:
                continue
            except ValueError:
                _ask(path, listed, 1)
        else:
            gone += clear_files([path], listed, dry)
    return gone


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
        # A cached page can be about many boats. One that loses the name no longer has its checksum, so no collector reads it again.
        gone += found + clear_files(_files(home / "http-cache"), listed, dry)
    return gone


def _private_map(root: Path, listed: DoNotCollect, dry: bool) -> int:
    grounds, slugs, shared = root / "grounds", set(), set()
    if not grounds.is_dir():
        return 0
    maps = [p for p in grounds.glob("zones*") if p.is_dir()]   # and the copies kept before a new one was built
    if not dry and _private_map(root, listed, True):   # the maps first: a run that dies after them finds the counts again
        _results((p for folder in maps for p in _files(folder) if re.fullmatch(r"zones-.*\.(?:json|geojson)", p.name)), listed)
    # A boat page's file name can carry the site's suffix ("sea-example-sh"); only the count rows say whose it is, so it goes first.
    for path in grounds.rglob("counts-*.jsonl"):
        rows = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
        for r in rows:
            if r.get("boat_slug"):
                (slugs if (whose := listed.whose(r)) == "listed" else shared if whose else set()).add(r["boat_slug"])
    gone, both = 0, slugs & shared   # the site gave one page to two boats
    slugs -= shared
    for path in grounds.rglob("*.json") if both and not dry else ():
        try:
            if isinstance(known := json.loads(path.read_text(encoding="utf-8")), dict) and both & known.keys():
                _changing(path, listed, int(path not in listed.changed))   # a later look finds no count row that says so
        except ValueError:
            continue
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
    return gone + clear_files(_files(grounds), listed, dry)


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


def _on_list(root: Path, store: str, listed: DoNotCollect, path: Path) -> None:
    _by_hand(root, lambda f: f["path"] != str(path), [_entry(listed, store, path, listed.changed[path][0])])


def _begin(root: Path, listed: DoNotCollect) -> None:
    """Files that lost only the name in an earlier run stay on the list: nothing in them says so any more."""
    listed.changed = {Path(f["path"]): (int(f["changed"]), list(f.get("lines") or ())) for f in do_not_collect.files_by_hand(root / BY_HAND) if f.get("changed")}


def _look_at_region(root: Path, listed: DoNotCollect, *more: Path) -> None:
    """What the registry and every file of the region say, before anything is judged. ``more``: files that are in none of its stores."""
    listed.watched = _watched(root)
    look_through((*_region_files(root), *more), listed)
    _begin(root, listed)


def clear_run(root: Path, files: Iterable[Path], listed: DoNotCollect) -> None:
    """Take the listed boats out of what a research run wrote, by what the whole region says. The files that lose only the name are on the person's list."""
    _look_at_region(root, listed)
    listed.noting = partial(_on_list, root, "box-registry", listed)
    clear_files(files, listed, False)


def clear(root: Path, listed: DoNotCollect, stores: Iterable[str]) -> dict[str, dict]:
    """Clear each store and look again. ``remaining`` is null when the store could not be read; ``undecided`` places wait for a person."""
    out, places = {}, {}
    _look_at_region(root, listed)
    for store in stores:
        listed.noting = partial(_on_list, root, store, listed)
        try:
            removed = STORES[store](root, listed, False)
            listed.by_hand.clear()
            out[store] = {"removed": removed, "remaining": STORES[store](root, listed, True), "undecided": sum(listed.by_hand.values())}
            places[store] = dict(listed.by_hand)
        except (OSError, ValueError, sqlite3.Error) as error:
            out[store] = {"removed": 0, "remaining": None, "undecided": 0, "error": type(error).__name__}
    # A store that could not be read keeps what was on the list for it. A file nobody can read is named for every store that waits for it.
    unread = [{"store": store, "path": str(p), "places": 0, "unreadable": True} for store in out if out[store]["undecided"] or out[store]["remaining"] is None for p in sorted(listed.unread) if p not in places.get(store, {})]
    _by_hand(root, lambda f: f.get("store") not in places and not (f.get("unreadable") and f.get("store") in out), [*(_entry(listed, store, p, n) for store, found in places.items() for p, n in sorted(found.items())), *unread])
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
            from .runs import fleet_var
            _look_at_region(fleet_var() / args.region, listed, *files)   # the copy alone does not say what the region knows of other boats
            _begin(home, listed)
            listed.noting = partial(_on_list, home, "feed-history", listed)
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
