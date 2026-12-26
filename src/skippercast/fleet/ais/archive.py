"""``python -m skippercast.fleet.ais archive``: the long-term copy of the raw day files (design.md section 11).

The raw store keeps ``thresholds.retention.raw_days`` of positions, then empties them in place
(store.py). Labelling, reprocessing and the fishing-grounds history need older days, so this command
copies every closed day file (``raw/YYYY-MM-DD.sqlite`` with a day before today, UTC) to an archive
directory outside the store, with SQLite's online backup API (consistent while the listener writes).

Rules:

- write once: a day is copied only when the archive has no copy of it yet. An existing copy is never
  replaced, updated or merged into, so nothing the store does later (retention emptying a table,
  late receipts, a replay with fewer fields) can change an archived row. The stated cost: rows that
  reach the store for a day after that day was archived stay in the store only;
- today's file is never copied (it is still being written);
- nothing is ever deleted from the archive, and the store is only read;
- one run at a time per archive directory (a lock file); a second run copies nothing and exits 1;
- each day is installed on its own: a complete snapshot ``<day>.sqlite.part`` is moved to its final
  name with a no-replace primitive (``renameat2(RENAME_NOREPLACE)``, or a hard link where the file
  system lacks rename flags), so a copy that appears at that name from anywhere, at any moment, is
  never overwritten (counted ``kept``). If neither primitive works there, the day fails rather than
  risk a replace. If a snapshot fails (for example the archive disk is
  full), its ``.part`` is removed, the days already installed stay (each is complete), nothing
  further is copied and the command exits 1 with ``failed``. Free space on the archive disk is the
  caller's check;
- the copies hold vessel identifiers and positions: directories this command creates are 0700 and
  the copies 0600, whatever the umask.

The archive directory comes from ``--dest`` or ``$SKIPPERCAST_FLEET_ARCHIVE``: ``<dest>/<region>/`` holds
the listener's aisstream day files, ``<dest>/<region>-open-waters/`` its Open Waters day files (``--store open-waters``:
the listener keeps them in a store of their own) and ``<dest>/<region>-backfill/`` those of the MarineCadastre backfill
store (``--store backfill``). Output is one JSON line of counts; no positions, MMSIs or times.
"""
from __future__ import annotations

import argparse
from contextlib import closing
import ctypes
from dataclasses import asdict, dataclass
from datetime import date, datetime, timezone
import errno
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import sys

from .store import DAY_FILE, TABLES, ais_root

__all__ = ["ArchiveResult", "archive", "main"]

ENV = "SKIPPERCAST_FLEET_ARCHIVE"
LOCK = ".archive.lock"
_AT_FDCWD, _RENAME_NOREPLACE = -100, 1   # <fcntl.h>, <linux/fs.h>
# --store -> (process.STORES source, archive directory suffix): the listener's two stores and the backfill's own.
STORES = {"live": ("aisstream", ""), "open-waters": ("open-waters", "-open-waters"),
          "backfill": ("marinecadastre", "-backfill")}


@dataclass
class ArchiveResult:
    files: int = 0          # closed day files in the store
    copied: int = 0         # days copied by this run (each had no archive copy)
    kept: int = 0           # days the archive already holds: left exactly as they are
    open_days: int = 0      # today's (or a future) file, not copied
    rows: int = 0           # rows in the archive copies written by this run
    failed: bool = False    # a snapshot failed (e.g. disk full): its .part removed, the run stopped
    busy: bool = False      # another archive run holds the lock


def _rows(path: Path) -> int:
    """Rows over every store table of one day file; a missing table counts 0."""
    with closing(sqlite3.connect(f"file:{path}?mode=ro", uri=True)) as con:
        present = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        return sum(con.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in TABLES if t in present)


def _private_dirs(path: Path) -> None:
    """Create ``path`` and any missing parents as 0700 (existing directories are left as they are)."""
    missing = []
    while not path.exists():
        missing.append(path)
        path = path.parent
    for p in reversed(missing):
        p.mkdir(mode=0o700, exist_ok=True)


def _snapshot(src: Path, tmp: Path) -> None:
    """One consistent single-file copy of ``src`` at ``tmp``, created 0600 (SQLite's journal copies that mode)."""
    tmp.unlink(missing_ok=True)
    os.close(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
    with closing(sqlite3.connect(f"file:{src}?mode=ro", uri=True)) as s, closing(sqlite3.connect(tmp)) as d:
        s.backup(d)
        d.execute("PRAGMA journal_mode = DELETE")   # a single self-contained file: no -wal/-shm siblings


def _renameat2():
    """libc's ``renameat2`` (Linux, glibc 2.28+), or ``None`` where it does not exist."""
    try:
        fn = ctypes.CDLL(None, use_errno=True).renameat2
    except (OSError, AttributeError):
        return None
    fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    fn.restype = ctypes.c_int
    return fn


def _install(tmp: Path, out: Path) -> bool:
    """Give the complete snapshot ``tmp`` the name ``out`` only if no file has it: ``False`` when one does.

    ``renameat2(RENAME_NOREPLACE)`` first (ext4, exFAT, ...); where the file system or libc has no rename
    flags, a hard link (fails on an existing name; the caller removes ``tmp``). Never ``os.replace``.
    """
    fn = _renameat2()
    if fn is not None:
        if fn(_AT_FDCWD, os.fsencode(tmp), _AT_FDCWD, os.fsencode(out), _RENAME_NOREPLACE) == 0:
            return True
        err = ctypes.get_errno()
        if err == errno.EEXIST:
            return False
        if err not in (errno.ENOSYS, errno.EINVAL):
            raise OSError(err, os.strerror(err), str(out))
    try:
        os.link(tmp, out)
    except FileExistsError:
        return False
    return True


def archive(raw: Path, dest: Path, today: date | None = None) -> ArchiveResult:
    """Copy the closed day files of ``raw`` that ``dest`` lacks, by the rules in the module docstring."""
    today = today or datetime.now(timezone.utc).date()
    result = ArchiveResult()
    closed = []
    for entry in sorted(raw.iterdir()) if raw.is_dir() else ():
        m = DAY_FILE.match(entry.name)
        if not m or not entry.is_file():
            continue
        if date(int(m[1]), int(m[2]), int(m[3])) >= today:
            result.open_days += 1
            continue
        closed.append(entry)
    result.files = len(closed)
    _private_dirs(dest)
    lock_fd = os.open(dest / LOCK, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            result.busy = True
            return result
        for src in closed:
            out = dest / src.name
            if out.exists():
                result.kept += 1   # write once: an archived day is never touched again
                continue
            tmp = out.with_name(out.name + ".part")
            try:
                _snapshot(src, tmp)
                rows = _rows(tmp)
                if not _install(tmp, out):   # a copy got that name meanwhile (not from an archive run): keep it
                    result.kept += 1
                    continue
            except (sqlite3.Error, OSError):
                result.failed = True
                return result
            finally:
                tmp.unlink(missing_ok=True)   # gone after a rename; after a link, a skip or a failure removed here
            result.copied += 1
            result.rows += rows
        return result
    finally:
        os.close(lock_fd)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="python -m skippercast.fleet.ais archive",
                                 description="copy closed raw day files to the long-term archive (write once)")
    ap.add_argument("--region", required=True)
    ap.add_argument("--dest", default=os.environ.get(ENV, ""), help=f"archive root (default ${ENV})")
    ap.add_argument("--store", choices=STORES, default="live",
                    help="live: the aisstream raw store -> <dest>/<region>; open-waters: the Open Waters raw store "
                         "-> <dest>/<region>-open-waters; backfill: the MarineCadastre store "
                         "-> <dest>/<region>-backfill")
    args = ap.parse_args(argv)
    if not args.dest.strip():
        print(f"archive: no destination (--dest or ${ENV})", file=sys.stderr)
        return 2
    from .process import STORES as SOURCE_STORES   # lazy: the processor's imports only for the CLI
    source, suffix = STORES[args.store]
    raw = SOURCE_STORES[source](ais_root(args.region)).raw_dir
    result = archive(raw, Path(args.dest).expanduser() / (args.region + suffix))
    print(json.dumps({"archive": asdict(result), "store": args.store}, sort_keys=True))
    return 1 if result.failed or result.busy else 0


if __name__ == "__main__":
    sys.exit(main())
